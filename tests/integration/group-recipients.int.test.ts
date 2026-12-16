/**
 * Group recipients (T6.2) against a real PostgreSQL set up like production (migrations as
 * avisa_migrator, everything else as avisa_app) and a fake Keycloak Admin API (never the
 * real realm):
 *
 * - the admin API sets a system's Keycloak client and the institutions it may target;
 * - a request to a group: refused without the client (400) or for another institution
 *   not granted (403); accepted otherwise, storing the group and never its members;
 * - the worker fans a 500-member group out into 500 inbox items in committed chunks,
 *   records the count, and resumes an interrupted fan-out without duplicates;
 * - an unknown role fails with GROUP_ROLE_NOT_FOUND, an empty group with GROUP_EMPTY,
 *   Keycloak down is retried.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import { INBOX_ERRORS, inboxHandler } from '../../src/channels/inapp/inbox-handler.js';
import { createPool } from '../../src/db/pool.js';
import { ForbiddenError, ValidationError } from '../../src/http/errors.js';
import type { AdminActor } from '../../src/modules/admin/access.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import { deliveryProcessor, DeliveryRetryError } from '../../src/modules/deliveries/processor.js';
import { pgDeliveryRepository } from '../../src/modules/deliveries/repository.js';
import { deliveryStateMachine } from '../../src/modules/deliveries/state-machine.js';
import { keycloakAdminClient } from '../../src/modules/groups/keycloak-admin.js';
import { groupResolver } from '../../src/modules/groups/resolver.js';
import { inboxEventBus, type InboxItemCreated } from '../../src/modules/inbox/events.js';
import { pgInboxRepository } from '../../src/modules/inbox/repository.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import type { NotificationRequest } from '../../src/modules/notifications/schemas.js';
import { notificationService } from '../../src/modules/notifications/service.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import { pgSuppressionLookup } from '../../src/modules/suppressions/repository.js';
import { systemService } from '../../src/modules/systems/service.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import { parseMasterKey } from '../../src/modules/webhooks/secrets.js';
import { webhookSecretService } from '../../src/modules/webhooks/secret-service.js';
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { pgBossDeliveryQueue } from '../../src/queue/delivery-queue.js';
import {
  FAKE_KEYCLOAK_CONFIG,
  fakeKeycloak,
  type FakeKeycloak,
  type FakeRealm,
} from '../support/keycloak-admin-fake.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const DGRN = 'inst-dgrn';
const BISTP = 'inst-bistp';
const OTHER = 'inst-outra';
const GROUP_SIZE = 500;
const CHUNK = 100;

const logs = captureLogs();
const { logger } = logs;
let database: TestDatabase;
let superuser: pg.Client;
let pool: pg.Pool;
let queue: QueueRuntime;
let keycloak: FakeKeycloak;
let govpay: SystemPrincipal;
let unlinked: SystemPrincipal;
let systems: ReturnType<typeof systemService>;

const admin: AdminActor = {
  sub: 'admin-1',
  profile: 'admin',
  institutionId: null,
  email: null,
  name: null,
  requestId: null,
};

const inboxEvents = inboxEventBus(logger);
const published: InboxItemCreated[] = [];
let onPublish: ((event: InboxItemCreated) => void) | undefined;
inboxEvents.subscribe((event) => {
  published.push(event);
  onPublish?.(event);
});

/**
 * GovPay's client: "gestor" is held by 300 DGRN people directly and by /Portal/DGRN/Gestores,
 * whose subgroup Tesouraria has 200 more (and its own subgroup Caixa, 0 new). Decoys: BISTP
 * people, people with two institutions, disabled people. "auditor" is held by nobody of
 * DGRN.
 */
function realm(): FakeRealm {
  const dgrn = (i: number) => `dgrn-${String(i).padStart(4, '0')}`;
  const direct = Array.from({ length: 300 }, (_, i) => dgrn(i));
  const viaGroup = Array.from({ length: 200 }, (_, i) => dgrn(300 + i));
  const decoys = [
    { id: 'bistp-1', attributes: { institutionId: [BISTP] } },
    { id: 'two-inst', attributes: { institutionId: [DGRN, BISTP] } },
    { id: 'disabled', enabled: false, attributes: { institutionId: [DGRN] } },
    { id: 'no-attribute' },
  ];
  return {
    clients: [
      {
        id: 'uuid-govpay',
        clientId: 'govpay',
        roles: [
          {
            name: 'gestor',
            users: [...direct, 'bistp-1', 'two-inst', 'disabled', 'no-attribute'],
            groups: ['g-gestores'],
          },
          { name: 'auditor', users: ['bistp-1'] },
        ],
      },
    ],
    users: [
      ...[...direct, ...viaGroup].map((id) => ({ id, attributes: { institutionId: [DGRN] } })),
      ...decoys,
    ],
    groups: [
      {
        id: 'g-gestores',
        path: '/Portal/DGRN/Gestores',
        members: [direct[0] ?? ''],
        children: ['g-tes'],
      },
      {
        id: 'g-tes',
        path: '/Portal/DGRN/Gestores/Tesouraria',
        members: viaGroup,
        children: ['g-caixa'],
      },
      { id: 'g-caixa', path: '/Portal/DGRN/Gestores/Tesouraria/Caixa', members: ['two-inst'] },
    ],
  };
}

function notifications(groupsEnabled = true) {
  return notificationService({
    pool,
    notifications: pgNotificationRepository(pool),
    senders: pgSenderLookup(pool),
    templates: pgTemplateLookup(pool),
    templateService: templateService(),
    suppressions: pgSuppressionLookup(pool),
    stateMachine: deliveryStateMachine({
      pool,
      events: deliveryEventBus(logger),
      metrics: deliveryMetrics(),
      logger,
    }),
    queue: pgBossDeliveryQueue(queue),
    logger,
    contentRetentionDays: 90,
    inappLinkDomains: ['gov.st'],
    groupsEnabled,
  });
}

function processor() {
  return deliveryProcessor({
    pool,
    repository: pgDeliveryRepository(),
    stateMachine: deliveryStateMachine({
      pool,
      events: deliveryEventBus(logger),
      metrics: deliveryMetrics(),
      logger,
    }),
    handlers: {
      inapp: inboxHandler({
        repository: pgInboxRepository(),
        events: inboxEvents,
        linkDomains: ['gov.st'],
        groups: {
          resolver: groupResolver({
            api: keycloakAdminClient(FAKE_KEYCLOAK_CONFIG, { fetch: keycloak.fetch }),
            institutionAttribute: 'institutionId',
            cacheTtlMs: 0,
          }),
          pool,
          chunkSize: CHUNK,
          logger,
        },
      }),
    },
    metrics: deliveryMetrics(),
    logger,
    maxAttempts: { sms: 3, email: 3, inapp: 3 },
  });
}

function toGroup(role: string, institutionId?: string): NotificationRequest {
  return {
    channels: ['inapp'],
    recipient: { group: { role, ...(institutionId === undefined ? {} : { institutionId }) } },
    text: { inapp: 'Um pagamento foi recebido.' },
  };
}

async function submit(principal: SystemPrincipal, request: NotificationRequest) {
  const { notification } = await notifications().submit(principal, randomUUID(), request);
  return notification.id;
}

async function deliver(notificationId: string, signal = new AbortController().signal) {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM deliveries WHERE notification_id = $1 AND channel = 'inapp'`,
    [notificationId],
  );
  const deliveryId = rows[0]?.id ?? '';
  const outcome = await processor().process({
    id: deliveryId,
    data: { deliveryId, notificationId, channel: 'inapp' },
    retryCount: 0,
    retryLimit: 3,
    signal,
  });
  return { deliveryId, outcome };
}

async function delivery(deliveryId: string) {
  const { rows } = await pool.query<{
    status: string;
    last_error: string | null;
    recipient_count: number | null;
    attempts: number;
  }>('SELECT status, last_error, recipient_count, attempts FROM deliveries WHERE id = $1', [
    deliveryId,
  ]);
  return rows[0];
}

async function inboxOf(notificationId: string): Promise<string[]> {
  const { rows } = await pool.query<{ user_id: string }>(
    'SELECT user_id FROM inbox_items WHERE notification_id = $1 ORDER BY user_id',
    [notificationId],
  );
  return rows.map((row) => row.user_id);
}

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  const appUrl = database.roles.appUrl;

  superuser = new pg.Client({ connectionString: database.url });
  await superuser.connect();
  // Fan-out chunks need a second connection while the delivery's is held.
  pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test-groups', logger, max: 6 });
  queue = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: 'avisa-test-groups-q',
    logger,
  });
  queue.start();
  await queue.started();

  await pool.query(
    `INSERT INTO institutions (id, name, status, synced_at)
     VALUES ($1, 'DGRN', 'active', now()), ($2, 'BISTP', 'active', now()),
            ($3, 'Outra', 'active', now())`,
    [DGRN, BISTP, OTHER],
  );
  const created = await pool.query<{ id: string; name: string }>(
    `INSERT INTO systems (name, display_name, institution_id)
     VALUES ('govpay', 'GovPay', $1), ('sigef', 'SIGEF', $1) RETURNING id, name`,
    [DGRN],
  );
  const id = (name: string) => created.rows.find((row) => row.name === name)?.id ?? '';
  govpay = {
    kind: 'system',
    systemId: id('govpay'),
    systemName: 'govpay',
    institutionId: DGRN,
    apiKeyPrefix: 'avisa_test0000',
  };
  unlinked = { ...govpay, systemId: id('sigef'), systemName: 'sigef' };
  systems = systemService({
    pool,
    webhookSecrets: webhookSecretService(pool, parseMasterKey(randomBytes(32).toString('base64'))),
  });
  keycloak = fakeKeycloak(realm());
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await queue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await superuser.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

describe('the admin API (T4.1)', () => {
  it("sets the system's Keycloak client and the institutions it may send groups to", async () => {
    const updated = await systems.update(admin, govpay.systemId, {
      autenticaClientId: 'govpay',
      groupInstitutionIds: [BISTP],
    });

    expect(updated).toMatchObject({ autenticaClientId: 'govpay', groupInstitutionIds: [BISTP] });
    const audit = await pool.query<{ diff: unknown }>(
      `SELECT diff FROM admin_audit_log WHERE target_id = $1 ORDER BY id DESC LIMIT 1`,
      [govpay.systemId],
    );
    expect(audit.rows[0]?.diff).toEqual({
      autenticaClientId: { from: null, to: 'govpay' },
      groupInstitutionIds: { from: [], to: [BISTP] },
    });
  });

  it("refuses the system's own institution and an unknown one", async () => {
    const error = await systems
      .update(admin, govpay.systemId, { groupInstitutionIds: [DGRN, 'inst-nenhuma'] })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).errors.map((e) => e.pointer)).toEqual([
      '/groupInstitutionIds/0',
      '/groupInstitutionIds/1',
    ]);
  });
});

describe('a request to a group', () => {
  it('is refused for a system without its Autentica client (400)', async () => {
    const error = await notifications()
      .submit(unlinked, randomUUID(), toGroup('gestor'))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).errors).toEqual([
      expect.objectContaining({
        pointer: '/recipient/group',
        detail: expect.stringContaining('autenticaClientId') as unknown,
      }),
    ]);
  });

  it('is refused when groups are not configured (400)', async () => {
    await expect(
      notifications(false).submit(govpay, randomUUID(), toGroup('gestor')),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('is refused for another institution the system was not granted (403)', async () => {
    const error = await notifications()
      .submit(govpay, randomUUID(), toGroup('gestor', OTHER))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ForbiddenError);
    const stored = await pool.query('SELECT 1 FROM notifications WHERE system_id = $1', [
      govpay.systemId,
    ]);
    expect(stored.rows).toEqual([]);
  });

  it('is accepted for its own institution and a granted one, storing only the group', async () => {
    const own = await submit(govpay, toGroup('gestor'));
    const granted = await submit(govpay, toGroup('gestor', BISTP));

    const { rows } = await pool.query(
      `SELECT recipient_user_id, recipient_group_client_id, recipient_group_role,
              recipient_group_institution_id
         FROM notifications WHERE id = ANY ($1::uuid[]) ORDER BY recipient_group_institution_id`,
      [[own, granted]],
    );
    expect(rows).toEqual([
      {
        recipient_user_id: null,
        recipient_group_client_id: 'govpay',
        recipient_group_role: 'gestor',
        recipient_group_institution_id: BISTP,
      },
      {
        recipient_user_id: null,
        recipient_group_client_id: 'govpay',
        recipient_group_role: 'gestor',
        recipient_group_institution_id: DGRN,
      },
    ]);
  });

  it('is a group alone in the database too', async () => {
    await expect(
      superuser.query(
        `INSERT INTO notifications (system_id, idempotency_key, request_hash, recipient_user_id,
                                    recipient_group_client_id, recipient_group_role,
                                    recipient_group_institution_id)
         VALUES ($1, 'k-alone-1', 'h', 'user-1', 'govpay', 'gestor', $2)`,
        [govpay.systemId, DGRN],
      ),
    ).rejects.toMatchObject({ constraint: 'notifications_group_alone' });
    await expect(
      superuser.query(
        `INSERT INTO notifications (system_id, idempotency_key, request_hash, recipient_group_role)
         VALUES ($1, 'k-alone-2', 'h', 'gestor')`,
        [govpay.systemId],
      ),
    ).rejects.toMatchObject({ constraint: 'notifications_group_complete' });
  });
});

describe('the fan-out in the worker', () => {
  it(`stores one inbox item per member of a ${String(GROUP_SIZE)}-member group`, async () => {
    published.length = 0;
    const id = await submit(govpay, toGroup('gestor'));

    const { deliveryId, outcome } = await deliver(id);

    expect(outcome).toBe('delivered');
    const members = await inboxOf(id);
    expect(members).toHaveLength(GROUP_SIZE);
    expect(members.every((m) => m.startsWith('dgrn-'))).toBe(true);
    expect(await delivery(deliveryId)).toMatchObject({
      status: 'delivered',
      recipient_count: GROUP_SIZE,
      last_error: null,
    });
    expect(published).toHaveLength(GROUP_SIZE);
    const events = await pool.query<{ from_status: string | null; to_status: string }>(
      'SELECT from_status, to_status FROM delivery_events WHERE delivery_id = $1 ORDER BY id',
      [deliveryId],
    );
    expect(events.rows).toEqual([
      { from_status: null, to_status: 'queued' },
      { from_status: 'queued', to_status: 'delivered' },
    ]);
    const view = await notifications().get(govpay, id);
    expect(view.deliveries[0]).toMatchObject({ status: 'delivered', recipients: GROUP_SIZE });
    // Who is in the group is never logged.
    expect(logs.text()).not.toContain('dgrn-0042');
  });

  it('resumes an interrupted fan-out without writing anyone twice', async () => {
    const id = await submit(govpay, toGroup('gestor'));
    const controller = new AbortController();
    let seen = 0;
    published.length = 0;
    // The job expires once two chunks are committed.
    onPublish = () => {
      seen += 1;
      if (seen === 2 * CHUNK) controller.abort();
    };

    const first = deliver(id, controller.signal);

    await expect(first).rejects.toBeInstanceOf(DeliveryRetryError);
    onPublish = undefined;
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM deliveries WHERE notification_id = $1`,
      [id],
    );
    const deliveryId = rows[0]?.id ?? '';
    expect(await inboxOf(id)).toHaveLength(2 * CHUNK);
    expect(await delivery(deliveryId)).toMatchObject({ status: 'queued', recipient_count: null });

    published.length = 0;
    const { outcome } = await deliver(id);

    expect(outcome).toBe('delivered');
    const members = await inboxOf(id);
    expect(members).toHaveLength(GROUP_SIZE);
    expect(new Set(members).size).toBe(GROUP_SIZE);
    expect(published).toHaveLength(GROUP_SIZE - 2 * CHUNK);
    expect(await delivery(deliveryId)).toMatchObject({
      status: 'delivered',
      recipient_count: GROUP_SIZE,
    });
  });

  it('reaches only the granted institution’s own people', async () => {
    const id = await submit(govpay, toGroup('gestor', BISTP));

    await deliver(id);

    expect(await inboxOf(id)).toEqual(['bistp-1']);
  });

  it('fails an unknown role with GROUP_ROLE_NOT_FOUND', async () => {
    const id = await submit(govpay, toGroup('tesoureiro'));

    const { deliveryId, outcome } = await deliver(id);

    expect(outcome).toBe('failed');
    expect(await delivery(deliveryId)).toMatchObject({
      status: 'failed',
      last_error: 'GROUP_ROLE_NOT_FOUND',
    });
    expect(await inboxOf(id)).toEqual([]);
  });

  it('fails an empty group with GROUP_EMPTY, never as delivered', async () => {
    const id = await submit(govpay, toGroup('auditor'));

    const { deliveryId, outcome } = await deliver(id);

    expect(outcome).toBe('failed');
    expect(await delivery(deliveryId)).toMatchObject({
      status: 'failed',
      last_error: INBOX_ERRORS.groupEmpty,
      recipient_count: 0,
    });
    expect(await inboxOf(id)).toEqual([]);
  });

  it('retries while Keycloak is down', async () => {
    const id = await submit(govpay, toGroup('gestor'));
    keycloak.outage = 503;

    try {
      await expect(deliver(id)).rejects.toBeInstanceOf(DeliveryRetryError);
    } finally {
      keycloak.outage = undefined;
    }
    const { rows } = await pool.query<{ id: string }>(
      'SELECT id FROM deliveries WHERE notification_id = $1',
      [id],
    );
    expect(await delivery(rows[0]?.id ?? '')).toMatchObject({
      status: 'queued',
      last_error: INBOX_ERRORS.groupResolverUnavailable,
    });
    expect(await inboxOf(id)).toEqual([]);
  });

  it('records one recipient for a notification to one person', async () => {
    const id = await submit(govpay, {
      channels: ['inapp'],
      recipient: { userId: 'user-1' },
      text: { inapp: 'Olá.' },
    });

    const { deliveryId } = await deliver(id);

    expect(await delivery(deliveryId)).toMatchObject({ status: 'delivered', recipient_count: 1 });
  });
});
