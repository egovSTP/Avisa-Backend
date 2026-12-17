/**
 * Sending from the dashboard (T9.1, ADR 0011) end to end, against a real PostgreSQL set up
 * like production (migrations as avisa_migrator, the API as avisa_app): scope, the API's
 * rules and limits, idempotency, origin and sent_by, the free-text preview, and the
 * people lookup through a fake Keycloak Admin API (never the real realm).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import pg from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { createAuthenticators } from '../../src/auth/authenticators.js';
import { CSRF_HEADER } from '../../src/auth/csrf.js';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import { newSessionId, SESSION_COOKIE, sessionKey } from '../../src/auth/session-cookies.js';
import { createPool } from '../../src/db/pool.js';
import { createFeatures } from '../../src/features.js';
import { pgApiKeyRepository } from '../../src/modules/api-keys/repository.js';
import type { NewSession } from '../../src/modules/auth/repository.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import { deliveryStateMachine } from '../../src/modules/deliveries/state-machine.js';
import { keycloakAdminClient } from '../../src/modules/groups/keycloak-admin.js';
import { institutionSync } from '../../src/modules/institutions/sync.js';
import { dashboardSends } from '../../src/modules/notifications/dashboard.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import {
  notificationService,
  type NotificationService,
} from '../../src/modules/notifications/service.js';
import { peopleService } from '../../src/modules/people/service.js';
import { senderAdminService } from '../../src/modules/senders/admin.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import { pgSuppressionLookup } from '../../src/modules/suppressions/repository.js';
import { systemService } from '../../src/modules/systems/service.js';
import { templateAdminService } from '../../src/modules/templates/admin.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import { usageLimits, type LimitDefaults } from '../../src/modules/usage/limits.js';
import { pgWebhookRepository } from '../../src/modules/webhooks/repository.js';
import { webhookSecretService } from '../../src/modules/webhooks/secret-service.js';
import { parseMasterKey } from '../../src/modules/webhooks/secrets.js';
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { pgBossDeliveryQueue } from '../../src/queue/delivery-queue.js';
import {
  testApiKeyConfig,
  testAutenticaConfig,
  TEST_ROLES,
  unusedKeySet,
} from '../support/auth.js';
import {
  fakeKeycloak,
  FAKE_KEYCLOAK_CONFIG,
  type FakeKeycloak,
} from '../support/keycloak-admin-fake.js';
import {
  memorySessionRepository,
  testLoginConfig,
  TEST_FRONTEND_ORIGIN,
  type MemorySessions,
} from '../support/sessions.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs, type CapturedLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const FIN = 'inst-financas';
const SAU = 'inst-saude';
const LOOKUP_LIMIT = 5;
const LIMITS: LimitDefaults = {
  requestsPerMinute: 1000,
  messagesPerRecipientPerHour: 1000,
  smsPartsPerDay: 1000,
  emailsPerDay: 1000,
};
/** The people the lookups find; their addresses must never reach a log line. */
const ANA = { id: 'user-ana', email: 'ana.costa@inic.gov.st' }; // of Finanças
const RUI = { id: 'user-rui', email: 'rui.neto@saude.gov.st' }; // of Saúde

let database: TestDatabase;
let superuser: pg.Client;
let pool: pg.Pool;
let queue: QueueRuntime;
let logs: CapturedLogs;
let sessions: MemorySessions;
let keycloak: FakeKeycloak;
let notifications: NotificationService;
let app: Express;

const cookies = { admin: '', finManager: '', sauManager: '', nobody: '' };
const systems = { fin: '', sau: '', finSuspended: '' };

async function signIn(overrides: Partial<NewSession>): Promise<string> {
  const cookie = newSessionId();
  const id = sessionKey(cookie);
  if (id === undefined) throw new Error('bad session id');
  await sessions.insert({
    id,
    sub: `user-${randomBytes(4).toString('hex')}`,
    name: null,
    email: null,
    roles: [],
    institutionId: null,
    institutionName: null,
    sid: `sid-${randomBytes(4).toString('hex')}`,
    idToken: 'id-token',
    ...overrides,
  });
  return `${SESSION_COOKIE}=${cookie}`;
}

/** A request from a signed-in person, with the frontend's Origin and the CSRF header. */
function as(cookie: string, method: 'get' | 'post', path: string, body?: object) {
  const req = request(app)
    [method](path)
    .set('Cookie', cookie)
    .set('Origin', TEST_FRONTEND_ORIGIN)
    .set(CSRF_HEADER.name, CSRF_HEADER.value);
  return body === undefined ? req : req.send(body);
}

async function one<T extends pg.QueryResultRow>(sql: string, values: unknown[] = []): Promise<T> {
  const row = (await pool.query<T>(sql, values)).rows[0];
  if (row === undefined) throw new Error(`no row from: ${sql}`);
  return row;
}

async function newSystem(
  institutionId: string,
  extra: { status?: string; requestsPerMinuteLimit?: number } = {},
): Promise<string> {
  const name = `sys-${randomBytes(4).toString('hex')}`;
  return (
    await one<{ id: string }>(
      `INSERT INTO systems (name, display_name, institution_id, status, webhook_url,
                            requests_per_minute_limit)
       VALUES ($1, $2, $3, $4::system_status, 'https://sistema.gov.st/webhook', $5)
       RETURNING id`,
      [
        name,
        `Sistema ${name}`,
        institutionId,
        extra.status ?? 'active',
        extra.requestsPerMinuteLimit ?? null,
      ],
    )
  ).id;
}

/** A dashboard send to Ana's inbox and her e-mail, on behalf of systemId. */
function sendBody(systemId: string, overrides: Record<string, unknown> = {}) {
  return {
    systemId,
    idempotencyKey: randomUUID(),
    channels: ['inapp', 'email'],
    recipient: { userId: ANA.id, email: 'ana.costa@example.org' },
    text: {
      inapp: 'Texto confidencial da caixa',
      emailSubject: 'Aviso do painel',
      emailText: 'Corpo do e-mail do painel',
    },
    ...overrides,
  };
}

interface Preview {
  sms?: { text: string; parts: number; maxParts: number; fits: boolean };
  email?: { subject: string; html: string };
  inapp?: unknown;
}

const idOf = (res: { body: unknown }): string => (res.body as { id: string }).id;

async function notificationCount(): Promise<number> {
  return (await one<{ n: number }>('SELECT count(*)::int AS n FROM notifications')).n;
}

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  superuser = new pg.Client({ connectionString: database.url });
  await superuser.connect();

  logs = captureLogs();
  const appUrl = database.roles.appUrl;
  pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test', logger: logs.logger });
  queue = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: 'avisa-test-queue',
    logger: logs.logger,
  });
  queue.start();
  await queue.started();

  notifications = notificationService({
    pool,
    notifications: pgNotificationRepository(pool),
    senders: pgSenderLookup(pool),
    templates: pgTemplateLookup(pool),
    templateService: templateService(),
    queue: pgBossDeliveryQueue(queue),
    suppressions: pgSuppressionLookup(pool),
    stateMachine: deliveryStateMachine({
      pool,
      events: deliveryEventBus(logs.logger),
      metrics: deliveryMetrics(),
      logger: logs.logger,
    }),
    logger: logs.logger,
    contentRetentionDays: 90,
    limits: usageLimits({ defaults: LIMITS, logger: logs.logger }),
  });
  keycloak = fakeKeycloak({
    clients: [],
    groups: [],
    users: [
      {
        id: ANA.id,
        email: ANA.email,
        firstName: 'Ana Maria',
        lastName: 'Costa',
        attributes: { institutionId: [FIN] },
      },
      {
        id: RUI.id,
        email: RUI.email,
        firstName: 'Rui',
        lastName: 'Neto',
        attributes: { institutionId: [SAU] },
      },
      {
        id: 'user-old',
        email: 'antigo@inic.gov.st',
        firstName: 'Velho',
        enabled: false,
        attributes: { institutionId: [FIN] },
      },
    ],
  });
  sessions = memorySessionRepository();
  app = createApp({
    nodeEnv: 'test',
    logger: logs.logger,
    readiness: [],
    authenticators: createAuthenticators({
      keys: unusedKeySet(),
      config: {
        apiKey: testApiKeyConfig(),
        autentica: testAutenticaConfig(),
        autenticaJwksUrl: new URL('http://127.0.0.1:9/never-used'),
        roles: TEST_ROLES,
        login: testLoginConfig(),
      },
      apiKeys: pgApiKeyRepository(pool),
      sessions,
      logger: logs.logger,
    }),
    features: createFeatures({
      notifications,
      admin: {
        pool,
        roles: TEST_ROLES,
        institutions: institutionSync({
          pool,
          source: { listAll: () => Promise.resolve([]) },
          logger: logs.logger,
        }),
        systems: systemService({
          pool,
          webhookSecrets: webhookSecretService(
            pool,
            parseMasterKey(randomBytes(32).toString('base64')),
          ),
        }),
        senders: senderAdminService({ pool, allowedDomains: ['avisa.gov.st'] }),
        templates: templateAdminService({ pool, notifications, testSendDailyLimit: 0 }),
        testSendDailyLimit: 0,
        limits: LIMITS,
        recipientHashKey: null,
        dashboardSends: dashboardSends({ pool, notifications }),
        people: peopleService({
          pool,
          directory: keycloakAdminClient(FAKE_KEYCLOAK_CONFIG, { fetch: keycloak.fetch }),
          hourlyLimit: LOOKUP_LIMIT,
          institutionAttribute: 'institutionId',
          logger: logs.logger,
        }),
      },
    }),
  });

  for (const [id, name] of [
    [FIN, 'Ministério das Finanças'],
    [SAU, 'Ministério da Saúde'],
  ]) {
    await pool.query(
      `INSERT INTO institutions (id, name, status, synced_at) VALUES ($1, $2, 'active', now())`,
      [id, name],
    );
  }
  systems.fin = await newSystem(FIN);
  systems.sau = await newSystem(SAU);
  systems.finSuspended = await newSystem(FIN, { status: 'suspended' });

  cookies.admin = await signIn({ sub: 'admin-1', name: 'Admin INIC', roles: [TEST_ROLES.admin] });
  cookies.finManager = await signIn({
    sub: 'gestor-fin',
    name: 'Gestora das Finanças',
    roles: [TEST_ROLES.institutionManager],
    institutionId: FIN,
  });
  cookies.sauManager = await signIn({
    sub: 'gestor-sau',
    roles: [TEST_ROLES.institutionManager],
    institutionId: SAU,
  });
  cookies.nobody = await signIn({ sub: 'sem-perfil', roles: ['outro'], institutionId: FIN });
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await queue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await superuser.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

describe('POST /admin/notifications: scope', () => {
  it('lets a manager send for their own institution, and refuses another (403)', async () => {
    const before = await notificationCount();
    const other = await as(
      cookies.finManager,
      'post',
      '/admin/notifications',
      sendBody(systems.sau),
    );
    expect(other.status).toBe(403);
    expect(await notificationCount()).toBe(before);

    const own = await as(cookies.finManager, 'post', '/admin/notifications', sendBody(systems.fin));
    expect(own.status).toBe(202);
    expect(own.headers.location).toBe(`notifications/${idOf(own)}`);
    expect(await notificationCount()).toBe(before + 1);
  });

  it('lets an admin send for any system', async () => {
    const res = await as(cookies.admin, 'post', '/admin/notifications', sendBody(systems.sau));
    expect(res.status).toBe(202);
  });

  it('answers 404 for a system that does not exist, 409 for one that is not active', async () => {
    const missing = await as(cookies.admin, 'post', '/admin/notifications', sendBody(randomUUID()));
    expect(missing.status).toBe(404);
    const suspended = await as(
      cookies.finManager,
      'post',
      '/admin/notifications',
      sendBody(systems.finSuspended),
    );
    expect(suspended.status).toBe(409);
  });

  it('needs a dashboard profile, a session and the anti-CSRF headers', async () => {
    const body = sendBody(systems.fin);
    expect((await as(cookies.nobody, 'post', '/admin/notifications', body)).status).toBe(403);
    expect(
      (
        await request(app)
          .post('/admin/notifications')
          .set('Origin', TEST_FRONTEND_ORIGIN)
          .set(CSRF_HEADER.name, CSRF_HEADER.value)
          .send(body)
      ).status,
    ).toBe(401);
    const noCsrf = await request(app)
      .post('/admin/notifications')
      .set('Cookie', cookies.admin)
      .set('Origin', TEST_FRONTEND_ORIGIN)
      .send(body);
    expect(noCsrf.status).toBe(403);
    const foreign = await request(app)
      .post('/admin/notifications')
      .set('Cookie', cookies.admin)
      .set('Origin', 'https://outro.example')
      .set(CSRF_HEADER.name, CSRF_HEADER.value)
      .send(body);
    expect(foreign.status).toBe(403);
  });
});

describe('POST /admin/notifications: the API rules', () => {
  it('validates with the same schema, without callbackUrl', async () => {
    const callback = await as(
      cookies.admin,
      'post',
      '/admin/notifications',
      sendBody(systems.fin, { callbackUrl: 'https://sistema.gov.st/cb' }),
    );
    expect(callback.status).toBe(400);
    const noText = await as(
      cookies.admin,
      'post',
      '/admin/notifications',
      sendBody(systems.fin, { text: { inapp: 'só a caixa' } }),
    );
    expect(noText.status).toBe(400);
    expect(JSON.stringify(noText.body)).toContain('/text/emailSubject');
  });

  it("uses the system's templates and senders: another system's template is a 400", async () => {
    const res = await as(
      cookies.admin,
      'post',
      '/admin/notifications',
      sendBody(systems.fin, {
        text: undefined,
        channels: ['inapp'],
        recipient: { userId: ANA.id },
        template: { key: 'nao-existe' },
      }),
    );
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain('nao-existe');
  });

  it("counts against the system's limits, with the API's requests", async () => {
    const limited = await newSystem(FIN, { requestsPerMinuteLimit: 1 });
    const first = await as(cookies.finManager, 'post', '/admin/notifications', sendBody(limited));
    expect(first.status).toBe(202);
    const before = await notificationCount();
    const second = await as(cookies.finManager, 'post', '/admin/notifications', sendBody(limited));
    expect(second.status).toBe(429);
    expect(Number(second.headers['retry-after'])).toBeGreaterThan(0);
    expect(await notificationCount()).toBe(before);
  });
});

describe('POST /admin/notifications: idempotency', () => {
  it('answers a repeat with the original, and a changed request with 409', async () => {
    const body = sendBody(systems.fin);
    const first = await as(cookies.finManager, 'post', '/admin/notifications', body);
    expect(first.status).toBe(202);
    const before = await notificationCount();

    const again = await as(cookies.finManager, 'post', '/admin/notifications', body);
    expect(again.status).toBe(202);
    expect(again.headers['idempotent-replayed']).toBe('true');
    // The same notification; a replay lists the deliveries by channel, not request order.
    const deliveries = (res: { body: unknown }) =>
      (res.body as { deliveries: { channel: string }[] }).deliveries.map((d) => d.channel).sort();
    expect(idOf(again)).toBe(idOf(first));
    expect(deliveries(again)).toEqual(deliveries(first));

    const changed = await as(cookies.finManager, 'post', '/admin/notifications', {
      ...body,
      text: { ...body.text, inapp: 'Outro texto' },
    });
    expect(changed.status).toBe(409);
    expect(await notificationCount()).toBe(before);
  });

  it("keeps the dashboard's keys apart from the system's own", async () => {
    const body = sendBody(systems.fin);
    const dashboard = await as(cookies.finManager, 'post', '/admin/notifications', body);
    expect(dashboard.status).toBe(202);

    const principal: SystemPrincipal = {
      kind: 'system',
      systemId: systems.fin,
      systemName: 'fin',
      institutionId: FIN,
      apiKeyPrefix: 'avisa_test0000',
    };
    const api = await notifications.submit(principal, body.idempotencyKey, {
      channels: ['inapp', 'email'],
      recipient: body.recipient,
      text: body.text,
    });
    expect(api.replayed).toBe(false);
    expect(api.notification.id).not.toBe(idOf(dashboard));
  });
});

describe('origin and sent_by', () => {
  let id = '';

  beforeAll(async () => {
    const res = await as(cookies.finManager, 'post', '/admin/notifications', sendBody(systems.fin));
    expect(res.status).toBe(202);
    id = idOf(res);
  });

  it('stores origin dashboard, who sent it and the prefixed key, and queues each channel', async () => {
    const row = await one<Record<string, unknown>>(
      `SELECT origin, sent_by_sub, sent_by_name, is_test, idempotency_key
         FROM notifications WHERE id = $1`,
      [id],
    );
    expect(row).toMatchObject({
      origin: 'dashboard',
      sent_by_sub: 'gestor-fin',
      sent_by_name: 'Gestora das Finanças',
      is_test: false,
    });
    expect(String(row.idempotency_key)).toMatch(/^dashboard:/);
    const { rows } = await pool.query<{ channel: string; status: string }>(
      'SELECT channel, status FROM deliveries WHERE notification_id = $1 ORDER BY channel',
      [id],
    );
    expect(rows).toEqual([
      { channel: 'email', status: 'queued' },
      { channel: 'inapp', status: 'queued' },
    ]);
  });

  it('shows them in the admin detail and list, never the content', async () => {
    const detail = await as(cookies.finManager, 'get', `/admin/notifications/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      origin: 'dashboard',
      sentBy: { sub: 'gestor-fin', name: 'Gestora das Finanças' },
      test: false,
    });
    const text = JSON.stringify(detail.body);
    expect(text).not.toContain('Texto confidencial');
    expect(text).not.toContain('Corpo do e-mail');

    const search = await as(cookies.admin, 'post', '/admin/notifications/search', {
      systemId: systems.fin,
      limit: 200,
    });
    const line = (search.body as { items: { id: string; origin: string }[] }).items.find(
      (item) => item.id === id,
    );
    expect(line).toMatchObject({ origin: 'dashboard', sentBy: { sub: 'gestor-fin' } });
  });

  it('marks a system request as api, with nobody behind it', async () => {
    const api = await notifications.submit(
      {
        kind: 'system',
        systemId: systems.fin,
        systemName: 'fin',
        institutionId: FIN,
        apiKeyPrefix: 'avisa_test0000',
      },
      randomUUID(),
      { channels: ['inapp'], recipient: { userId: ANA.id }, text: { inapp: 'Do sistema' } },
    );
    const detail = await as(cookies.admin, 'get', `/admin/notifications/${api.notification.id}`);
    expect(detail.body).toMatchObject({ origin: 'api', sentBy: null });
  });

  it('sends no webhook to the system for it, though the system has a webhook', async () => {
    const client = await pool.connect();
    try {
      expect(await pgWebhookRepository().webhookUrlFor(client, id)).toBeNull();
    } finally {
      client.release();
    }
  });

  it('logs who sent it, never the content or their name', () => {
    const accepted = logs
      .lines()
      .find((line) => line.message === 'notification accepted' && line.notificationId === id);
    expect(accepted).toMatchObject({ origin: 'dashboard', sentBy: 'gestor-fin' });
    const all = logs.text();
    expect(all).not.toContain('Texto confidencial');
    expect(all).not.toContain('Corpo do e-mail');
    expect(all).not.toContain('Gestora das Finanças');
  });

  it('refuses a dashboard row without its sender, and a sender on an API row (CHECK)', async () => {
    // As the superuser: avisa_app cannot update notifications at all.
    await expect(
      superuser.query(`UPDATE notifications SET sent_by_sub = NULL WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514', constraint: 'notifications_sent_by' });
    await expect(
      superuser.query(
        `UPDATE notifications SET sent_by_sub = 'x' WHERE id <> $1 AND origin = 'api'`,
        [id],
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'notifications_sent_by' });
  });
});

describe('POST /admin/notifications/preview', () => {
  it('renders free text per channel, as it would arrive', async () => {
    const before = await notificationCount();
    const res = await as(cookies.finManager, 'post', '/admin/notifications/preview', {
      systemId: systems.fin,
      text: {
        sms: 'Atenção: pagamento até 31/12 — obrigado',
        emailSubject: 'Aviso',
        emailText: 'Olá Ana',
        inapp: 'Na caixa',
        inappTitle: 'Aviso',
      },
    });
    expect(res.status).toBe(200);
    const preview = res.body as Preview;
    expect(preview.sms).toMatchObject({ parts: 1, maxParts: 3, fits: true });
    expect(preview.sms?.text).toBe('Atencao: pagamento ate 31/12 - obrigado');
    expect(preview.email?.subject).toBe('Aviso');
    expect(preview.email?.html).toContain('Olá Ana');
    expect(preview.email?.html).toContain('Sistema sys-');
    expect(preview.inapp).toEqual({ title: 'Aviso', body: 'Na caixa', link: null });
    expect(await notificationCount()).toBe(before);
  });

  it('says when an SMS is too long', async () => {
    const res = await as(cookies.admin, 'post', '/admin/notifications/preview', {
      systemId: systems.fin,
      text: { sms: 'x'.repeat(500) },
    });
    const preview = res.body as Preview;
    expect(preview.sms).toMatchObject({ parts: 4, fits: false });
    expect(preview.email).toBeUndefined();
  });

  it('cannot show a confidential notice without the inbox page (503)', async () => {
    const res = await as(cookies.admin, 'post', '/admin/notifications/preview', {
      systemId: systems.fin,
      confidential: true,
      text: { inapp: 'x' },
    });
    expect(res.status).toBe(503);
  });

  it("is scoped like the send: another institution's system is a 403", async () => {
    const res = await as(cookies.sauManager, 'post', '/admin/notifications/preview', {
      systemId: systems.fin,
      text: { inapp: 'x' },
    });
    expect(res.status).toBe(403);
  });
});

describe('GET /admin/people', () => {
  const lookup = (cookie: string, email: string) =>
    as(cookie, 'get', `/admin/people?email=${encodeURIComponent(email)}`);

  it('finds a person by exact e-mail: their id and a masked name', async () => {
    const res = await lookup(cookies.finManager, 'Ana.Costa@inic.gov.st');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ userId: ANA.id, maskedName: 'A** M**** C****' });
    expect(
      keycloak.reads.some((read) => read.startsWith('/users?') && read.includes('exact=true')),
    ).toBe(true);
  });

  it('answers 404 for nobody, a disabled account or part of an address', async () => {
    expect((await lookup(cookies.finManager, 'ninguem@inic.gov.st')).status).toBe(404);
    expect((await lookup(cookies.finManager, 'antigo@inic.gov.st')).status).toBe(404);
    expect((await lookup(cookies.finManager, 'costa@inic.gov.st')).status).toBe(404);
  });

  it("finds only their own institution's people for a manager; anyone for an admin", async () => {
    // Rui is of Saúde: for the Finanças manager he is not found, with no hint he exists.
    const other = await lookup(cookies.finManager, RUI.email);
    expect(other.status).toBe(404);
    expect(JSON.stringify(other.body)).not.toContain(RUI.id);
    expect((await lookup(cookies.sauManager, RUI.email)).body).toEqual({
      userId: RUI.id,
      maskedName: 'R** N***',
    });
    expect((await lookup(cookies.sauManager, ANA.email)).status).toBe(404);
    expect((await lookup(cookies.admin, RUI.email)).status).toBe(200);
  });

  it('refuses what is not an address (400)', async () => {
    expect((await lookup(cookies.admin, 'ana')).status).toBe(400);
  });

  it('limits lookups per person per hour, found or not (429 with Retry-After)', async () => {
    // gestor-fin has made 5 lookups above: the limit.
    const res = await lookup(cookies.finManager, ANA.email);
    expect(res.status).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    // Another person has their own count.
    expect((await lookup(cookies.sauManager, RUI.email)).status).toBe(200);
  });

  it('answers 503 when Autentica cannot be read', async () => {
    keycloak.outage = 500;
    try {
      expect((await lookup(cookies.admin, ANA.email)).status).toBe(503);
    } finally {
      keycloak.outage = undefined;
    }
  });

  it('never logs the address looked up, not even in the request line', () => {
    const all = logs.text().toLowerCase();
    for (const address of [ANA.email, RUI.email, 'ninguem@inic.gov.st', 'antigo@inic.gov.st']) {
      expect(all).not.toContain(address);
      expect(all).not.toContain(encodeURIComponent(address));
    }
    // Nor its masked form: the query is dropped from the request line.
    expect(all).not.toMatch(/\/admin\/people\?/);
    const looked = logs.lines().filter((line) => line.message === 'person lookup');
    expect(looked.length).toBeGreaterThan(0);
    expect(looked[0]).toMatchObject({ actor: 'gestor-fin' });
  });
});
