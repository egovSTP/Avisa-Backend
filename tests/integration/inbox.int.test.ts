/**
 * The in-app inbox (T6.1) against a real PostgreSQL set up like production (migrations as
 * avisa_migrator, everything else as avisa_app):
 *
 * - an inapp delivery stores one inbox item and is delivered in the same transaction;
 *   inbox.created goes out after the commit; a repeated job stores nothing more;
 * - a link off INAPP_LINK_DOMAINS is refused when the notification is requested (400), and
 *   fails the delivery if the domains changed in between;
 * - the unread count of a person with 10 000 items is read from its own index;
 * - the retention purge leaves a placeholder in place of the content, read state kept;
 * - avisa_app may change only read_at and deleted_at.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import { INBOX_ERRORS, inboxHandler } from '../../src/channels/inapp/inbox-handler.js';
import { createPool } from '../../src/db/pool.js';
import { ValidationError } from '../../src/http/errors.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import { deliveryProcessor, type RunOutcome } from '../../src/modules/deliveries/processor.js';
import { pgDeliveryRepository } from '../../src/modules/deliveries/repository.js';
import { deliveryStateMachine } from '../../src/modules/deliveries/state-machine.js';
import { inboxEventBus, type InboxItemCreated } from '../../src/modules/inbox/events.js';
import { pgInboxRepository } from '../../src/modules/inbox/repository.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import type { NotificationRequest } from '../../src/modules/notifications/schemas.js';
import { notificationService } from '../../src/modules/notifications/service.js';
import { retentionPurge } from '../../src/modules/retention/purge.js';
import { parseRecipientHashKey } from '../../src/modules/retention/recipient-hash.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import { pgSuppressionLookup } from '../../src/modules/suppressions/repository.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { pgBossDeliveryQueue } from '../../src/queue/delivery-queue.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const PG_INSUFFICIENT_PRIVILEGE = '42501';
const UNREAD_INDEX = 'inbox_items_user_id_read_at_deleted_at_system_id_idx';

const { logger } = captureLogs();
let database: TestDatabase;
let superuser: pg.Client;
let pool: pg.Pool;
let queue: QueueRuntime;
let principal: SystemPrincipal;
let submitService: ReturnType<typeof notificationService>;

const inboxEvents = inboxEventBus(logger);
const published: InboxItemCreated[] = [];
inboxEvents.subscribe((event) => {
  published.push(event);
});

/** A processor with the real inbox handler, on the given link domains. */
function processor(linkDomains: readonly string[] = ['gov.st']) {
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
      inapp: inboxHandler({ repository: pgInboxRepository(), events: inboxEvents, linkDomains }),
    },
    metrics: deliveryMetrics(),
    logger,
    maxAttempts: { sms: 3, email: 3, inapp: 3 },
  });
}

async function submit(request: NotificationRequest): Promise<string> {
  const { notification } = await submitService.submit(principal, randomUUID(), request);
  return notification.id;
}

/** Runs the inapp job of the notification once. */
async function deliver(notificationId: string, linkDomains?: readonly string[]) {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM deliveries WHERE notification_id = $1 AND channel = 'inapp'`,
    [notificationId],
  );
  const deliveryId = rows[0]?.id ?? '';
  const outcome: RunOutcome = await processor(linkDomains).process({
    id: deliveryId,
    data: { deliveryId, notificationId, channel: 'inapp' },
    retryCount: 0,
    retryLimit: 3,
    signal: new AbortController().signal,
  });
  return { deliveryId, outcome };
}

interface ItemRow {
  id: string;
  user_id: string;
  system_id: string;
  title: string | null;
  body: string | null;
  link: string | null;
  priority: string;
  read_at: Date | null;
  purged_at: Date | null;
}

async function items(notificationId: string): Promise<ItemRow[]> {
  const { rows } = await pool.query<ItemRow>(
    `SELECT id, user_id, system_id, title, body, link, priority, read_at, purged_at
       FROM inbox_items WHERE notification_id = $1`,
    [notificationId],
  );
  return rows;
}

/** A notification with the receipt template: title, body and a link on govpay.gov.st. */
function receipt(userId: string, ref = 'GP-2026-0042'): NotificationRequest {
  return {
    channels: ['inapp'],
    recipient: { userId },
    template: { key: 'recibo' },
    variables: { ref, valor: 1500 },
  };
}

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  const appUrl = database.roles.appUrl;

  superuser = new pg.Client({ connectionString: database.url });
  await superuser.connect();
  pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test-inbox', logger });
  queue = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: 'avisa-test-inbox-q',
    logger,
  });
  queue.start();
  await queue.started();

  await pool.query(
    `INSERT INTO institutions (id, name, status, synced_at) VALUES ('inst-financas', 'Finanças', 'active', now())`,
  );
  const system = await pool.query<{ id: string }>(
    `INSERT INTO systems (name, display_name, institution_id) VALUES ('govpay', 'GovPay', 'inst-financas')
     RETURNING id`,
  );
  const systemId = system.rows[0]?.id ?? '';
  const template = async (key: string, link: string, highPriority: boolean) => {
    const created = await pool.query<{ id: string }>(
      'INSERT INTO templates (system_id, key, high_priority) VALUES ($1, $2, $3) RETURNING id',
      [systemId, key, highPriority],
    );
    await pool.query(
      `INSERT INTO template_versions (template_id, system_id, version, variables, inapp_title,
                                      inapp_body, inapp_link)
       VALUES ($1, $2, 1, '[{"name": "valor", "type": "money"}, {"name": "ref"}]',
               'Pagamento recebido', 'Recebemos {{valor}}.', $3)`,
      [created.rows[0]?.id, systemId, link],
    );
  };
  await template('recibo', 'https://govpay.gov.st/recibos/{{ref}}', true);
  await template('fora', 'https://example.org/recibos/{{ref}}', false);
  principal = {
    kind: 'system',
    systemId,
    systemName: 'govpay',
    institutionId: 'inst-financas',
    apiKeyPrefix: 'avisa_test0000',
  };
  submitService = notificationService({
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
  });
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await queue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await superuser.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

describe('delivery to one person', () => {
  it('stores one inbox item and delivers, then publishes inbox.created', async () => {
    const userId = `user-${randomUUID()}`;
    const id = await submit(receipt(userId));

    const { deliveryId, outcome } = await deliver(id);

    expect(outcome).toBe('delivered');
    const [item, ...more] = await items(id);
    expect(more).toEqual([]);
    expect(item).toMatchObject({
      user_id: userId,
      system_id: principal.systemId,
      title: 'Pagamento recebido',
      link: 'https://govpay.gov.st/recibos/GP-2026-0042',
      priority: 'high',
      read_at: null,
      purged_at: null,
    });
    expect(item?.body).toMatch(/^Recebemos 1[\s.]?500/);
    const delivery = await pool.query<{ status: string; delivered_at: Date | null }>(
      'SELECT status, delivered_at FROM deliveries WHERE id = $1',
      [deliveryId],
    );
    expect(delivery.rows[0]?.status).toBe('delivered');
    expect(delivery.rows[0]?.delivered_at).toBeInstanceOf(Date);
    const events = await pool.query<{ from_status: string | null; to_status: string }>(
      'SELECT from_status, to_status FROM delivery_events WHERE delivery_id = $1 ORDER BY id',
      [deliveryId],
    );
    expect(events.rows).toEqual([
      { from_status: null, to_status: 'queued' },
      { from_status: 'queued', to_status: 'delivered' },
    ]);
    expect(published).toContainEqual({ type: 'inbox.created', userId, itemId: item?.id });
  });

  it('stores raw text with no title, at normal priority', async () => {
    const userId = `user-${randomUUID()}`;
    const id = await submit({
      channels: ['inapp'],
      recipient: { userId },
      text: { inapp: 'A sua ordem foi paga.' },
    });

    await deliver(id);

    expect(await items(id)).toEqual([
      expect.objectContaining({
        title: null,
        body: 'A sua ordem foi paga.',
        link: null,
        priority: 'normal',
      }),
    ]);
  });

  it('stores nothing more when the job runs again', async () => {
    const id = await submit(receipt(`user-${randomUUID()}`));
    await deliver(id);

    const again = await deliver(id);

    expect(again.outcome).toBe('skipped');
    expect(await items(id)).toHaveLength(1);
  });
});

describe('links', () => {
  it('refuses a template whose link is off the allowed domains (400)', async () => {
    const request: NotificationRequest = { ...receipt(`user-${randomUUID()}`) };
    request.template = { key: 'fora' };

    await expect(submit(request)).rejects.toBeInstanceOf(ValidationError);
  });

  it('fails the delivery if the link is no longer allowed, storing nothing', async () => {
    const id = await submit(receipt(`user-${randomUUID()}`));

    const { deliveryId, outcome } = await deliver(id, ['inic.st']);

    expect(outcome).toBe('failed');
    expect(await items(id)).toEqual([]);
    const delivery = await pool.query<{ status: string; last_error: string }>(
      'SELECT status, last_error FROM deliveries WHERE id = $1',
      [deliveryId],
    );
    expect(delivery.rows[0]).toEqual({
      status: 'failed',
      last_error: INBOX_ERRORS.linkNotAllowed,
    });
  });
});

describe('the unread count', () => {
  it('of a person with 10 000 items is read from its own index', async () => {
    const heavy = `user-${randomUUID()}`;
    // 10 000 items for one person (1 000 unread) and 40 000 for others.
    await superuser.query(
      `WITH n AS (
           INSERT INTO notifications (system_id, idempotency_key, request_hash, recipient_user_id)
           SELECT $1, 'seed-' || g, repeat('ab', 32), $2 FROM generate_series(1, 10000) AS g
           RETURNING id
         ), numbered AS (SELECT id, row_number() OVER () AS g FROM n)
         INSERT INTO inbox_items (user_id, notification_id, system_id, body, read_at)
         SELECT u.user_id, numbered.id, $1, 'Texto',
                CASE WHEN u.user_id = $2 AND numbered.g > 1000 THEN now() END
           FROM numbered
          CROSS JOIN LATERAL (
            VALUES ($2), ('other-' || numbered.g % 700), ('other-' || (numbered.g % 700 + 700)),
                   ('other-' || (numbered.g % 700 + 1400)), ('other-' || (numbered.g % 700 + 2100))
          ) AS u (user_id)`,
      [principal.systemId, heavy],
    );
    await superuser.query('VACUUM ANALYZE inbox_items');

    const { rows } = await pool.query<{ 'QUERY PLAN': unknown }>(
      `EXPLAIN (FORMAT JSON)
         SELECT system_id, count(*) FROM inbox_items
          WHERE user_id = '${heavy}' AND read_at IS NULL AND deleted_at IS NULL
          GROUP BY system_id`,
    );
    const plan = JSON.stringify(rows[0]?.['QUERY PLAN']);
    expect(plan).toContain(UNREAD_INDEX);
    // The by-system count (T6.3) never visits the table.
    expect(plan).toContain('Index Only Scan');
    expect(plan).not.toContain('Seq Scan');

    const count = await pool.query<{ count: string }>(
      `SELECT count(*) FROM inbox_items
          WHERE user_id = $1 AND read_at IS NULL AND deleted_at IS NULL`,
      [heavy],
    );
    expect(count.rows[0]?.count).toBe('1000');
  }, 60_000);
});

describe('the retention purge', () => {
  it('leaves a placeholder in place of the content and keeps the read state', async () => {
    const id = await submit(receipt(`user-${randomUUID()}`));
    await deliver(id);
    await pool.query('UPDATE inbox_items SET read_at = now() WHERE notification_id = $1', [id]);
    await superuser.query(
      `UPDATE notification_contents SET purge_after = now() - interval '1 day'
        WHERE notification_id = $1`,
      [id],
    );

    const key = parseRecipientHashKey(randomBytes(32).toString('base64'));
    await retentionPurge({ pool, key, logger, batchSize: 100 }).run();

    const [item] = await items(id);
    expect(item).toMatchObject({
      title: 'Notificação expirada',
      body: null,
      link: null,
      priority: 'high',
    });
    expect(item?.read_at).toBeInstanceOf(Date);
    expect(item?.purged_at).toBeInstanceOf(Date);
  });

  it('fails an in-app delivery whose content was purged before it ran', async () => {
    const id = await submit(receipt(`user-${randomUUID()}`));
    await superuser.query(
      `UPDATE notification_contents SET purge_after = now() - interval '1 day'
        WHERE notification_id = $1`,
      [id],
    );
    const key = parseRecipientHashKey(randomBytes(32).toString('base64'));
    await retentionPurge({ pool, key, logger, batchSize: 100 }).run();

    const { outcome } = await deliver(id);

    expect(outcome).toBe('failed');
    expect(await items(id)).toEqual([]);
  });
});

describe('privileges of avisa_app', () => {
  it('may mark an item read or deleted, never change its content', async () => {
    const id = await submit(receipt(`user-${randomUUID()}`));
    await deliver(id);

    await pool.query(
      'UPDATE inbox_items SET read_at = now(), deleted_at = now() WHERE notification_id = $1',
      [id],
    );
    await expect(
      pool.query(`UPDATE inbox_items SET body = 'outro' WHERE notification_id = $1`, [id]),
    ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
    await expect(
      pool.query('DELETE FROM inbox_items WHERE notification_id = $1', [id]),
    ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
  });
});
