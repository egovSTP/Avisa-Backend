/**
 * Limits per system and the usage report (T4.2) end to end, against a real PostgreSQL set
 * up like production (migrations as avisa_migrator, the API and pg-boss as avisa_app).
 *
 * Two API instances, each with its own connection pool and pg-boss, share the database,
 * as two servers behind the PDI would: the limits must hold across both. Limits are set
 * through the admin API (T4.1); people come in with a session cookie, kept in memory.
 * Nothing is delivered: the state machine moves deliveries by hand where a test needs it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import pg from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { createAuthenticators } from '../../src/auth/authenticators.js';
import { CSRF_HEADER } from '../../src/auth/csrf.js';
import { newSessionId, SESSION_COOKIE, sessionKey } from '../../src/auth/session-cookies.js';
import { createPool } from '../../src/db/pool.js';
import { createFeatures } from '../../src/features.js';
import type { Problem } from '../../src/http/problem.js';
import { pgApiKeyRepository } from '../../src/modules/api-keys/repository.js';
import { apiKeyService } from '../../src/modules/api-keys/service.js';
import type { NewSession } from '../../src/modules/auth/repository.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import {
  deliveryStateMachine,
  type DeliveryStateMachine,
} from '../../src/modules/deliveries/state-machine.js';
import { institutionSync } from '../../src/modules/institutions/sync.js';
import { dashboardSends } from '../../src/modules/notifications/dashboard.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import { peopleService } from '../../src/modules/people/service.js';
import { notificationService } from '../../src/modules/notifications/service.js';
import { senderAdminService } from '../../src/modules/senders/admin.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import { pgSuppressionLookup } from '../../src/modules/suppressions/repository.js';
import { systemService } from '../../src/modules/systems/service.js';
import { templateAdminService } from '../../src/modules/templates/admin.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import { usageLimits, type LimitDefaults } from '../../src/modules/usage/limits.js';
import type { UsageReport } from '../../src/modules/usage/report.js';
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

/** Generous defaults: each test sets the limit it is about on its own system. */
const DEFAULTS: LimitDefaults = {
  requestsPerMinute: 1000,
  messagesPerRecipientPerHour: 1000,
  smsPartsPerDay: 100_000,
  emailsPerDay: 100_000,
};

interface Instance {
  pool: pg.Pool;
  queue: QueueRuntime;
  app: Express;
}

let database: TestDatabase;
let logs: CapturedLogs;
let sessions: MemorySessions;
let a: Instance;
let b: Instance;
/** Moves deliveries by hand, as a worker would. */
let stateMachine: DeliveryStateMachine;
let senderIds: { avisa: string; impostos: string };
const cookies = { admin: '', finManager: '' };

async function startInstance(name: string): Promise<Instance> {
  if (database.roles === undefined) throw new Error('no avisa roles');
  const appUrl = database.roles.appUrl;
  const pool = createPool({ databaseUrl: appUrl, applicationName: name, logger: logs.logger });
  const queue = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: `${name}-queue`,
    logger: logs.logger,
  });
  queue.start();
  await queue.started();

  const machine = deliveryStateMachine({
    pool,
    events: deliveryEventBus(logs.logger),
    metrics: deliveryMetrics(),
    logger: logs.logger,
  });
  const notifications = notificationService({
    pool,
    notifications: pgNotificationRepository(pool),
    senders: pgSenderLookup(pool),
    templates: pgTemplateLookup(pool),
    templateService: templateService(),
    queue: pgBossDeliveryQueue(queue),
    suppressions: pgSuppressionLookup(pool),
    stateMachine: machine,
    logger: logs.logger,
    contentRetentionDays: 90,
    limits: usageLimits({ defaults: DEFAULTS, logger: logs.logger }),
  });
  const app = createApp({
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
        limits: DEFAULTS,
        recipientHashKey: null,
        dashboardSends: dashboardSends({ pool, notifications }),
        people: peopleService({
          pool,
          directory: null,
          hourlyLimit: 30,
          institutionAttribute: 'institutionId',
          logger: logs.logger,
        }),
      },
    }),
  });
  return { pool, queue, app };
}

async function signIn(overrides: Partial<NewSession>): Promise<string> {
  const cookie = newSessionId();
  const id = sessionKey(cookie);
  if (id === undefined) throw new Error('bad session id');
  await sessions.insert({
    id,
    sub: `user-${randomBytes(4).toString('hex')}`,
    name: 'Pessoa de Teste',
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

function admin(cookie: string, method: 'get' | 'patch', path: string, body?: object) {
  const req = request(a.app)
    [method](path)
    .set('Cookie', cookie)
    .set('Origin', TEST_FRONTEND_ORIGIN)
    .set(CSRF_HEADER.name, CSRF_HEADER.value);
  return body === undefined ? req : req.send(body);
}

async function one<T extends pg.QueryResultRow>(sql: string, values: unknown[] = []): Promise<T> {
  const row = (await a.pool.query<T>(sql, values)).rows[0];
  if (row === undefined) throw new Error(`no row from: ${sql}`);
  return row;
}

interface TestSystem {
  id: string;
  key: string;
}

/** A system of FIN with both SMS senders (AVISA its default), its limits set by an admin. */
async function newSystem(limits: Record<string, number> = {}): Promise<TestSystem> {
  const name = `sys-${randomBytes(4).toString('hex')}`;
  const { id } = await one<{ id: string }>(
    `INSERT INTO systems (name, display_name, institution_id) VALUES ($1, $1, $2) RETURNING id`,
    [name, FIN],
  );
  for (const sender of [senderIds.avisa, senderIds.impostos]) {
    await a.pool.query(
      'INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)',
      [id, sender],
    );
  }
  await a.pool.query('UPDATE systems SET default_sms_sender_id = $1 WHERE id = $2', [
    senderIds.avisa,
    id,
  ]);
  if (Object.keys(limits).length > 0) {
    const patched = await admin(cookies.admin, 'patch', `/admin/systems/${id}`, limits);
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject(limits);
  }
  const { key } = await apiKeyService(pgApiKeyRepository(a.pool)).issue({
    systemName: name,
    label: 'testes',
  });
  return { id, key };
}

/** A different phone number per call, so no per-recipient limit gets in the way. */
let phoneSeq = 0;
function nextPhone(): string {
  phoneSeq += 1;
  return `99${String(10000 + phoneSeq)}`;
}

function sms(phone = nextPhone(), text = 'O seu pagamento foi recebido.') {
  return { channels: ['sms'], recipient: { phone }, text: { sms: text } };
}

function email(address: string) {
  return {
    channels: ['email'],
    recipient: { email: address },
    text: { emailSubject: 'Aviso', emailText: 'Tem um aviso.' },
  };
}

function post(
  system: TestSystem,
  body: object,
  key: string = randomUUID(),
  instance: Instance = a,
) {
  return request(instance.app)
    .post('/notifications')
    .set('X-API-Key', system.key)
    .set('Idempotency-Key', key)
    .send(body);
}

async function notificationsOf(systemId: string): Promise<number> {
  return (
    await one<{ n: number }>('SELECT count(*)::int AS n FROM notifications WHERE system_id = $1', [
      systemId,
    ])
  ).n;
}

async function deliveryOf(notificationId: string, channel: string): Promise<string> {
  return (
    await one<{ id: string }>(
      'SELECT id FROM deliveries WHERE notification_id = $1 AND channel = $2',
      [notificationId, channel],
    )
  ).id;
}

async function pending(systemId: string): Promise<{ sms_parts: number; emails: number }> {
  const { rows } = await a.pool.query<{ sms_parts: number; emails: number }>(
    'SELECT sms_parts, emails FROM usage_pending WHERE system_id = $1',
    [systemId],
  );
  return rows[0] ?? { sms_parts: 0, emails: 0 };
}

function limitWarnings(systemId: string): Record<string, unknown>[] {
  return logs
    .lines()
    .filter((line) => line.alert === 'usage-limit' && line.systemId === systemId)
    .map(({ limit, percent, used, max }) => ({ limit, percent, used, max }));
}

function expectLimitHit(
  res: request.Response,
  limit: string,
  max: number,
  retryAfter: { min: number; max: number },
): void {
  expect(res.status).toBe(429);
  expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
  const problem = res.body as Problem;
  expect(problem).toMatchObject({
    type: 'urn:avisa:problem:usage-limit-exceeded',
    status: 429,
    limit,
    max,
  });
  const header = Number(res.headers['retry-after']);
  expect(Number.isInteger(header)).toBe(true);
  expect(header).toBeGreaterThanOrEqual(retryAfter.min);
  expect(header).toBeLessThanOrEqual(retryAfter.max);
  expect(problem.retryAfter).toBe(header);
}

function secondsToMidnight(): number {
  const now = new Date();
  return (
    (Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) / 1000
  );
}

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);

  logs = captureLogs();
  sessions = memorySessionRepository();
  a = await startInstance('avisa-test-a');
  b = await startInstance('avisa-test-b');
  stateMachine = deliveryStateMachine({
    pool: a.pool,
    events: deliveryEventBus(logs.logger),
    metrics: deliveryMetrics(),
    logger: logs.logger,
  });

  for (const [id, name] of [
    [FIN, 'Ministério das Finanças'],
    [SAU, 'Ministério da Saúde'],
  ]) {
    await a.pool.query(
      `INSERT INTO institutions (id, name, status, synced_at) VALUES ($1, $2, 'active', now())`,
      [id, name],
    );
  }
  const sender = async (name: string) =>
    (await one<{ id: string }>('INSERT INTO sms_senders (name) VALUES ($1) RETURNING id', [name]))
      .id;
  senderIds = { avisa: await sender('AVISA'), impostos: await sender('IMPOSTOS') };

  cookies.admin = await signIn({ sub: 'admin-1', roles: [TEST_ROLES.admin] });
  cookies.finManager = await signIn({
    sub: 'gestor-fin',
    roles: [TEST_ROLES.institutionManager],
    institutionId: FIN,
  });
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  for (const instance of [a, b]) {
    await instance.queue.stop().catch(() => undefined);
    await instance.pool.end().catch(() => undefined);
  }
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

describe('requests per minute', () => {
  it('holds across two API instances, under concurrent requests', async () => {
    const system = await newSystem({ requestsPerMinuteLimit: 5 });
    const other = await newSystem({ requestsPerMinuteLimit: 5 });

    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, i) => post(system, sms(), randomUUID(), i % 2 === 0 ? a : b)),
    );

    const statuses = responses.map((res) => res.status).sort();
    expect(statuses).toEqual([...Array<number>(5).fill(202), ...Array<number>(7).fill(429)]);
    for (const res of responses.filter((r) => r.status === 429)) {
      expectLimitHit(res, 'requests-per-minute', 5, { min: 1, max: 60 });
    }
    // Nothing of a refused request is stored, nor enqueued.
    expect(await notificationsOf(system.id)).toBe(5);
    expect(await pending(system.id)).toEqual({ sms_parts: 5, emails: 0 });
    // Another system is not affected.
    expect((await post(other, sms(), randomUUID(), b)).status).toBe(202);
  });

  it('does not count an idempotent retry of an existing notification', async () => {
    const system = await newSystem({ requestsPerMinuteLimit: 2 });
    const body = sms();
    const first = await post(system, body, 'pedido-0001', a);
    expect(first.status).toBe(202);

    const retry = await post(system, body, 'pedido-0001', b);
    expect(retry.status).toBe(202);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body).toEqual(first.body);

    expect((await post(system, sms(), 'pedido-0002', b)).status).toBe(202);
    // At the limit now: a retry still gets the original, a new request does not pass.
    const atLimit = await post(system, body, 'pedido-0001', a);
    expect(atLimit.status).toBe(202);
    expect(atLimit.body).toEqual(first.body);
    expectLimitHit(await post(system, sms(), 'pedido-0003', a), 'requests-per-minute', 2, {
      min: 1,
      max: 60,
    });
    expect(await notificationsOf(system.id)).toBe(2);
  });
});

describe('SMS parts per day', () => {
  it("sums sms_usage_daily over the system's senders, plus what is still queued", async () => {
    const system = await newSystem({ smsDailyLimit: 10 });
    // Sent earlier today, from two senders: 7 parts.
    for (const [senderId, parts] of [
      [senderIds.avisa, 4],
      [senderIds.impostos, 3],
    ] as const) {
      await a.pool.query(
        `INSERT INTO sms_usage_daily (day, system_id, institution_id, sms_sender_id, messages, parts)
         VALUES ((now() AT TIME ZONE 'UTC')::date, $1, $2, $3, $4, $4)`,
        [system.id, FIN, senderId, parts],
      );
    }

    // 8 of 10: the 80% warning.
    const one = await post(system, sms());
    expect(one.status).toBe(202);
    expect(limitWarnings(system.id)).toEqual([
      { limit: 'sms-parts-per-day', percent: 80, used: 8, max: 10 },
    ]);

    // Two parts (200 characters): 10 of 10, the limit reached but not passed.
    const two = await post(system, sms(nextPhone(), 'x'.repeat(200)));
    expect(two.status).toBe(202);
    expect(limitWarnings(system.id)).toEqual([
      { limit: 'sms-parts-per-day', percent: 80, used: 8, max: 10 },
      { limit: 'sms-parts-per-day', percent: 100, used: 10, max: 10 },
    ]);

    // One more part: refused until midnight (UTC), whichever instance it reaches.
    const refused = await post(system, sms(), randomUUID(), b);
    const midnight = secondsToMidnight();
    expectLimitHit(refused, 'sms-parts-per-day', 10, {
      min: Math.floor(midnight) - 5,
      max: Math.ceil(midnight) + 5,
    });
    expect(await notificationsOf(system.id)).toBe(2);
    // An e-mail is another limit.
    expect((await post(system, email('joana@example.org'))).status).toBe(202);

    // Sent: the parts move from queued to the day's counter; the total stays the same.
    const oneId = (one.body as { id: string }).id;
    await stateMachine.transition({
      deliveryId: await deliveryOf(oneId, 'sms'),
      to: 'sent',
      parts: 1,
    });
    expect(await pending(system.id)).toEqual({ sms_parts: 2, emails: 1 });
    expect((await post(system, sms())).status).toBe(429);

    // Failed before Unitel took it: never billed, its part is free again.
    const twoId = (two.body as { id: string }).id;
    await stateMachine.transition({
      deliveryId: await deliveryOf(twoId, 'sms'),
      to: 'failed',
      errorCode: 'TEST',
    });
    expect(await pending(system.id)).toEqual({ sms_parts: 0, emails: 1 });
    expect((await post(system, sms())).status).toBe(202);
  });
});

describe('e-mails per day', () => {
  it('counts e-mails queued and sent (usage_daily.emails)', async () => {
    const system = await newSystem({ emailDailyLimit: 1 });
    const first = await post(system, email('ana@example.org'));
    expect(first.status).toBe(202);
    expectLimitHit(await post(system, email('rui@example.org')), 'emails-per-day', 1, {
      min: 1,
      max: 86_400,
    });

    await stateMachine.transition({
      deliveryId: await deliveryOf((first.body as { id: string }).id, 'email'),
      to: 'sent',
    });
    const counted = await one<{ emails: number }>(
      `SELECT emails FROM usage_daily
        WHERE system_id = $1 AND day = (now() AT TIME ZONE 'UTC')::date`,
      [system.id],
    );
    expect(counted.emails).toBe(1);
    expect(await pending(system.id)).toEqual({ sms_parts: 0, emails: 0 });
    expect((await post(system, email('rui@example.org'))).status).toBe(429);
  });
});

describe('messages per recipient per hour', () => {
  it('counts every notification to the same phone, e-mail or user', async () => {
    const system = await newSystem({ recipientHourlyLimit: 2 });
    const phone = nextPhone();
    expect((await post(system, sms(phone))).status).toBe(202);
    expect((await post(system, sms(phone), randomUUID(), b)).status).toBe(202);

    // The same phone, now with an e-mail too: that phone has had its two.
    const both = {
      channels: ['sms', 'email'],
      recipient: { phone, email: 'maria@example.org' },
      text: { sms: 'Aviso.', emailSubject: 'Aviso', emailText: 'Aviso.' },
    };
    const refused = await post(system, both);
    expectLimitHit(refused, 'messages-per-recipient-per-hour', 2, { min: 3500, max: 3600 });
    expect(JSON.stringify(refused.body)).not.toContain(phone.slice(-4));

    // Other recipients are not affected; the refused one was not counted for the e-mail.
    expect((await post(system, email('maria@example.org'))).status).toBe(202);
    expect((await post(system, sms())).status).toBe(202);
    expect(await notificationsOf(system.id)).toBe(4);
  });
});

describe('GET /admin/usage', () => {
  const FROM = '2026-01-01';
  const TO = '2026-01-31';
  let govpay: TestSystem;
  let sihs: string;

  beforeAll(async () => {
    govpay = await newSystem();
    sihs = (
      await one<{ id: string }>(
        `INSERT INTO systems (name, display_name, institution_id)
         VALUES ('sihs-relatorio', 'SIHS', $1) RETURNING id`,
        [SAU],
      )
    ).id;
    await a.pool.query(`UPDATE systems SET name = 'govpay-relatorio' WHERE id = $1`, [govpay.id]);
    {
      const client = a.pool;
      const sms = `INSERT INTO sms_usage_daily (day, system_id, institution_id, sms_sender_id, messages, parts)
                   VALUES ($1, $2, $3, $4, $5, $6)`;
      await client.query(sms, ['2026-01-05', govpay.id, FIN, senderIds.avisa, 10, 12]);
      await client.query(sms, ['2026-01-20', govpay.id, FIN, senderIds.impostos, 5, 5]);
      await client.query(sms, ['2026-01-20', sihs, SAU, senderIds.avisa, 2, 4]);
      // Outside the period.
      await client.query(sms, ['2026-02-01', govpay.id, FIN, senderIds.avisa, 100, 100]);
      const mail = `INSERT INTO usage_daily (day, system_id, institution_id, emails) VALUES ($1, $2, $3, $4)`;
      await client.query(mail, ['2026-01-10', govpay.id, FIN, 7]);
      await client.query(mail, ['2026-01-31', sihs, SAU, 3]);
    }
  });

  it('reports per institution, system and sender in JSON', async () => {
    const byInstitution = await admin(
      cookies.admin,
      'get',
      `/admin/usage?from=${FROM}&to=${TO}&groupBy=institution`,
    );
    expect(byInstitution.status).toBe(200);
    expect(byInstitution.body).toEqual({
      from: FROM,
      to: TO,
      groupBy: 'institution',
      rows: [
        {
          id: SAU,
          name: 'Ministério da Saúde',
          institution: null,
          smsMessages: 2,
          smsParts: 4,
          emails: 3,
        },
        {
          id: FIN,
          name: 'Ministério das Finanças',
          institution: null,
          smsMessages: 15,
          smsParts: 17,
          emails: 7,
        },
      ],
      totals: { smsMessages: 17, smsParts: 21, emails: 10 },
    });

    const bySystem = await admin(
      cookies.admin,
      'get',
      `/admin/usage?from=${FROM}&to=${TO}&groupBy=system`,
    );
    expect((bySystem.body as UsageReport).rows).toEqual([
      {
        id: govpay.id,
        name: 'govpay-relatorio',
        institution: { id: FIN, name: 'Ministério das Finanças' },
        smsMessages: 15,
        smsParts: 17,
        emails: 7,
      },
      {
        id: sihs,
        name: 'sihs-relatorio',
        institution: { id: SAU, name: 'Ministério da Saúde' },
        smsMessages: 2,
        smsParts: 4,
        emails: 3,
      },
    ]);

    const bySender = await admin(
      cookies.admin,
      'get',
      `/admin/usage?from=${FROM}&to=${TO}&groupBy=sender`,
    );
    expect(bySender.body).toMatchObject({
      rows: [
        { name: 'AVISA', smsMessages: 12, smsParts: 16, emails: null },
        { name: 'IMPOSTOS', smsMessages: 5, smsParts: 5, emails: null },
      ],
      totals: { smsMessages: 17, smsParts: 21, emails: null },
    });
  });

  it('answers in CSV when asked', async () => {
    const res = await admin(
      cookies.admin,
      'get',
      `/admin/usage?from=${FROM}&to=${TO}&groupBy=system`,
    ).set('Accept', 'text/csv');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename=avisa-consumo-system-${FROM}-${TO}.csv`,
    );
    expect(res.text).toBe(
      'id,name,institution_id,institution_name,sms_messages,sms_parts,emails\r\n' +
        `${govpay.id},govpay-relatorio,${FIN},Ministério das Finanças,15,17,7\r\n` +
        `${sihs},sihs-relatorio,${SAU},Ministério da Saúde,2,4,3\r\n`,
    );
  });

  it("shows a manager only their own institution's usage", async () => {
    const res = await admin(
      cookies.finManager,
      'get',
      `/admin/usage?from=${FROM}&to=${TO}&groupBy=system`,
    );
    expect(res.status).toBe(200);
    const report = res.body as UsageReport;
    expect(report.rows.map((row) => row.id)).toEqual([govpay.id]);
    expect(report.totals).toEqual({ smsMessages: 15, smsParts: 17, emails: 7 });
  });

  it('refuses a bad period and a format it does not have', async () => {
    const backwards = await admin(cookies.admin, 'get', `/admin/usage?from=${TO}&to=${FROM}`);
    expect(backwards.status).toBe(400);
    const tooLong = await admin(cookies.admin, 'get', '/admin/usage?from=2025-01-01&to=2026-01-02');
    expect(tooLong.status).toBe(400);
    const png = await admin(cookies.admin, 'get', `/admin/usage?from=${FROM}&to=${TO}`).set(
      'Accept',
      'image/png',
    );
    expect(png.status).toBe(406);
  });
});
