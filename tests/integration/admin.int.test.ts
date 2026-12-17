/**
 * The admin API (T4.1) end to end, against a real PostgreSQL set up like production
 * (migrations as avisa_migrator, the API and pg-boss as avisa_app). People come in with a
 * session cookie (ADR 0006); the sessions themselves are in memory (their SQL repository
 * has its own tests). The Institutions API is a fake source: nothing talks to the PDI.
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
import { UNKNOWN_INSTITUTION_DETAIL } from '../../src/modules/admin/access.js';
import { pgApiKeyRepository } from '../../src/modules/api-keys/repository.js';
import type { NewSession } from '../../src/modules/auth/repository.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import { deliveryStateMachine } from '../../src/modules/deliveries/state-machine.js';
import type { SourceInstitution } from '../../src/modules/institutions/client.js';
import { institutionSync } from '../../src/modules/institutions/sync.js';
import { dashboardSends } from '../../src/modules/notifications/dashboard.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import { peopleService } from '../../src/modules/people/service.js';
import {
  parseRecipientHashKey,
  recipientHash,
} from '../../src/modules/retention/recipient-hash.js';
import { notificationService } from '../../src/modules/notifications/service.js';
import { senderAdminService } from '../../src/modules/senders/admin.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import { pgSuppressionLookup } from '../../src/modules/suppressions/repository.js';
import { systemService } from '../../src/modules/systems/service.js';
import { templateAdminService } from '../../src/modules/templates/admin.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import type { LimitDefaults } from '../../src/modules/usage/limits.js';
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
const EDU = 'inst-educacao';
const TEST_SEND_LIMIT = 2;
const HASH_KEY = parseRecipientHashKey(randomBytes(32).toString('base64'));
const LIMITS: LimitDefaults = {
  requestsPerMinute: 1000,
  messagesPerRecipientPerHour: 1000,
  smsPartsPerDay: 1000,
  emailsPerDay: 1000,
};

let database: TestDatabase;
let superuser: pg.Client;
let pool: pg.Pool;
let queue: QueueRuntime;
let logs: CapturedLogs;
let sessions: MemorySessions;
let app: Express;

/** What the fake Institutions API lists; tests change it before a sync. */
let listed: SourceInstitution[] = [];

function institution(id: string, name: string, extra: Partial<SourceInstitution> = {}) {
  return { id, name, status: 'active', codeUg: null, ministryName: null, ...extra };
}

/** Session cookies, by person. */
const cookies = { admin: '', finManager: '', sauManager: '', nobody: '' };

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

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** A request from a signed-in person (with the frontend's Origin, as the browser sends). */
function as(cookie: string, method: Method, path: string, body?: object) {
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

interface AuditRow {
  action: string;
  actor_sub: string;
  actor_profile: string;
  target_type: string;
  target_id: string | null;
  institution_id: string | null;
  diff: Record<string, unknown>;
}

async function auditCount(): Promise<number> {
  return (await one<{ n: number }>('SELECT count(*)::int AS n FROM admin_audit_log')).n;
}

/** Audit rows written since `since` rows existed, oldest first. */
async function auditSince(since: number): Promise<AuditRow[]> {
  const { rows } = await pool.query<AuditRow>(
    'SELECT * FROM admin_audit_log ORDER BY id OFFSET $1',
    [since],
  );
  return rows;
}

/** Ids filled in by the tests, in order. */
const ids = { govpay: '', sihs: '', avisaMail: '' };
let govpayKey = '';
let sihsKey = '';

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

  const metrics = deliveryMetrics();
  const notifications = notificationService({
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
      metrics,
      logger: logs.logger,
    }),
    logger: logs.logger,
    contentRetentionDays: 90,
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
          source: { listAll: () => Promise.resolve(listed.map((i) => ({ ...i }))) },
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
        templates: templateAdminService({
          pool,
          notifications,
          testSendDailyLimit: TEST_SEND_LIMIT,
        }),
        testSendDailyLimit: TEST_SEND_LIMIT,
        limits: LIMITS,
        recipientHashKey: HASH_KEY,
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

  cookies.admin = await signIn({ sub: 'admin-1', roles: [TEST_ROLES.admin] });
  cookies.finManager = await signIn({
    sub: 'gestor-fin',
    roles: [TEST_ROLES.institutionManager],
    institutionId: FIN,
    email: 'gestora@financas.gov.st',
  });
  cookies.sauManager = await signIn({
    sub: 'gestor-sau',
    roles: [TEST_ROLES.institutionManager],
    institutionId: SAU,
  });
  cookies.nobody = await signIn({ sub: 'sem-perfil', roles: ['outro-papel'], institutionId: FIN });

  ids.avisaMail = (
    await one<{ id: string }>(`SELECT id FROM email_senders WHERE address = 'noreply@avisa.gov.st'`)
  ).id;
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await queue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await superuser.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

// The tests build on one another, in order: institutions, then systems, then the rest.

describe('access', () => {
  it('needs a session, and one of the two profiles', async () => {
    expect((await request(app).get('/admin/me')).status).toBe(401);
    expect((await as(cookies.nobody, 'get', '/admin/me')).status).toBe(403);
    const me = await as(cookies.admin, 'get', '/admin/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ profile: 'admin', institution: null });
  });

  it('refuses a manager of an institution Avisa does not know', async () => {
    const stranger = await signIn({
      sub: 'gestor-falso',
      roles: [TEST_ROLES.institutionManager],
      institutionId: 'inst-inexistente',
    });
    const res = await as(stranger, 'get', '/admin/me');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ detail: UNKNOWN_INSTITUTION_DETAIL });
  });

  it('refuses a manager of an institution Avisa knows as inactive', async () => {
    await superuser.query(
      `INSERT INTO institutions (id, name, status, synced_at)
       VALUES ('inst-extinta', 'Extinta', 'inactive', now())`,
    );
    const manager = await signIn({
      sub: 'gestor-extinta',
      roles: [TEST_ROLES.institutionManager],
      institutionId: 'inst-extinta',
    });
    const res = await as(manager, 'get', '/admin/me');
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ detail: UNKNOWN_INSTITUTION_DETAIL });
    await superuser.query(`DELETE FROM institutions WHERE id = 'inst-extinta'`);
  });

  it('refuses a write without the frontend Origin (CSRF)', async () => {
    const res = await request(app)
      .post('/admin/sms-senders')
      .set('Cookie', cookies.admin)
      .send({ name: 'CSRF' });
    expect(res.status).toBe(403);
  });
});

describe('institutions sync', () => {
  it('inserts, updates and deactivates, and audits who asked', async () => {
    listed = [
      institution(FIN, 'Ministério das Finanças', { codeUg: '101' }),
      institution(SAU, 'Ministério da Saúde'),
      institution(EDU, 'Ministério da Educação'),
    ];
    const before = await auditCount();
    const first = await as(cookies.admin, 'post', '/admin/institutions/sync');
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ listed: 3, inserted: 3, updated: 0, deactivated: 0 });

    listed = [
      institution(FIN, 'Ministério do Plano e Finanças', { codeUg: '101' }),
      institution(SAU, 'Ministério da Saúde'),
    ];
    const second = await as(cookies.admin, 'post', '/admin/institutions/sync');
    expect(second.body).toMatchObject({
      listed: 2,
      inserted: 0,
      updated: 1,
      deactivated: 1,
      unchanged: 1,
    });
    const { rows } = await pool.query<{ id: string; name: string; status: string }>(
      'SELECT id, name, status FROM institutions ORDER BY id',
    );
    expect(rows).toEqual([
      { id: EDU, name: 'Ministério da Educação', status: 'inactive' },
      { id: FIN, name: 'Ministério do Plano e Finanças', status: 'active' },
      { id: SAU, name: 'Ministério da Saúde', status: 'active' },
    ]);

    const audit = await auditSince(before);
    expect(audit.map((a) => a.action)).toEqual(['institution.sync', 'institution.sync']);
    expect(audit[1]).toMatchObject({ actor_sub: 'admin-1', actor_profile: 'admin' });
  });

  it('refuses an empty list while institutions are active (503), changing nothing', async () => {
    listed = [];
    const res = await as(cookies.admin, 'post', '/admin/institutions/sync');
    expect(res.status).toBe(503);
    const active = await one<{ n: number }>(
      `SELECT count(*)::int AS n FROM institutions WHERE status = 'active'`,
    );
    expect(active.n).toBe(2);
    listed = [institution(FIN, 'Ministério do Plano e Finanças', { codeUg: '101' })];
  });

  it('is for admins only; a manager sees only their own institution', async () => {
    expect((await as(cookies.finManager, 'post', '/admin/institutions/sync')).status).toBe(403);
    const list = await as(cookies.finManager, 'get', '/admin/institutions');
    expect(list.status).toBe(200);
    expect((list.body as { id: string }[]).map((i) => i.id)).toEqual([FIN]);
    expect((await as(cookies.finManager, 'get', `/admin/institutions/${SAU}`)).status).toBe(404);
    const me = await as(cookies.finManager, 'get', '/admin/me');
    expect(me.body).toMatchObject({
      profile: 'institution-manager',
      institution: { id: FIN, known: true },
      testSends: { email: true, sms: false, dailyLimit: TEST_SEND_LIMIT },
    });
  });
});

describe('systems', () => {
  it('an admin creates systems, audited with their institution', async () => {
    const before = await auditCount();
    const govpay = await as(cookies.admin, 'post', '/admin/systems', {
      name: 'govpay',
      displayName: 'GovPay',
      institutionId: FIN,
      webhookUrl: 'https://govpay.gov.st/avisa',
    });
    expect(govpay.status).toBe(201);
    ids.govpay = (govpay.body as { id: string }).id;
    const sihs = await as(cookies.admin, 'post', '/admin/systems', {
      name: 'sihs',
      displayName: 'SIHS',
      institutionId: SAU,
    });
    expect(sihs.status).toBe(201);
    ids.sihs = (sihs.body as { id: string }).id;

    const audit = await auditSince(before);
    expect(audit.map((a) => [a.action, a.target_id, a.institution_id])).toEqual([
      ['system.create', ids.govpay, FIN],
      ['system.create', ids.sihs, SAU],
    ]);
  });

  it('refuses a system in an inactive institution', async () => {
    const res = await as(cookies.admin, 'post', '/admin/systems', {
      name: 'escola',
      displayName: 'Escola',
      institutionId: EDU,
    });
    expect(res.status).toBe(400);
  });

  it("a manager cannot read another institution's systems (404)", async () => {
    const list = await as(cookies.finManager, 'get', '/admin/systems');
    expect((list.body as { id: string }[]).map((s) => s.id)).toEqual([ids.govpay]);
    // Even asking for the other institution by filter.
    const filtered = await as(cookies.finManager, 'get', `/admin/systems?institutionId=${SAU}`);
    expect(filtered.body).toEqual([]);
    expect((await as(cookies.finManager, 'get', `/admin/systems/${ids.sihs}`)).status).toBe(404);
    expect((await as(cookies.finManager, 'get', `/admin/systems/${ids.govpay}`)).status).toBe(200);
    for (const path of [
      `/admin/systems/${ids.sihs}/api-keys`,
      `/admin/systems/${ids.sihs}/webhook-secrets`,
    ]) {
      expect((await as(cookies.finManager, 'get', path)).status).toBe(404);
    }
  });

  it('a manager cannot change senders or limits (403), even of their own system', async () => {
    const before = await auditCount();
    const sender = await as(cookies.admin, 'post', '/admin/sms-senders', { name: 'GOVPAY' });
    expect(sender.status).toBe(201);
    const senderId = (sender.body as { id: string }).id;

    const refused = [
      as(cookies.finManager, 'patch', `/admin/systems/${ids.govpay}`, { smsDailyLimit: 10 }),
      as(cookies.finManager, 'patch', `/admin/systems/${ids.govpay}`, {
        emailSenderOverrideId: ids.avisaMail,
      }),
      as(cookies.finManager, 'put', `/admin/systems/${ids.govpay}/sms-senders/${senderId}`, {}),
      as(cookies.finManager, 'post', '/admin/sms-senders', { name: 'OUTRO' }),
      as(cookies.finManager, 'patch', `/admin/sms-senders/${senderId}`, { active: false }),
      as(cookies.finManager, 'get', '/admin/email-senders'),
      as(cookies.finManager, 'put', '/admin/settings/default-email-sender', {
        emailSenderId: ids.avisaMail,
      }),
      as(cookies.finManager, 'put', `/admin/institutions/${FIN}/default-email-sender`, {
        emailSenderId: ids.avisaMail,
      }),
      as(cookies.finManager, 'post', `/admin/systems/${ids.govpay}/api-keys`, { label: 'x' }),
      as(cookies.finManager, 'post', `/admin/systems/${ids.govpay}/webhook-secrets/rotate`, {}),
      as(cookies.finManager, 'post', '/admin/email-suppressions/search', {}),
    ];
    for (const res of await Promise.all(refused)) expect(res.status).toBe(403);

    const assigned = await as(
      cookies.admin,
      'put',
      `/admin/systems/${ids.govpay}/sms-senders/${senderId}`,
      { default: true },
    );
    expect(assigned.status).toBe(200);
    expect(assigned.body).toMatchObject({ defaultSmsSender: { name: 'GOVPAY' } });
    // The list carries the SMS senders as well, for the manager too.
    const listed = await as(cookies.finManager, 'get', '/admin/systems');
    expect(listed.body).toEqual([
      expect.objectContaining({
        id: ids.govpay,
        smsSenders: [{ id: senderId, name: 'GOVPAY', active: true }],
        defaultSmsSender: { id: senderId, name: 'GOVPAY', active: true },
      }),
    ]);
    const limited = await as(cookies.admin, 'patch', `/admin/systems/${ids.govpay}`, {
      smsDailyLimit: 500,
    });
    expect(limited.body).toMatchObject({ smsDailyLimit: 500 });

    const audit = await auditSince(before);
    expect(audit.map((a) => a.action)).toEqual([
      'sms-sender.create',
      'system.assign-sms-sender',
      'system.update',
    ]);
    expect(audit[2]?.diff).toEqual({ smsDailyLimit: { from: null, to: 500 } });
  });
});

describe('effective e-mail sender', () => {
  type Effective = { address: string; source: string } | null;

  /** The system view's, after checking the list says the same (one query for all). */
  async function effective(): Promise<Effective> {
    const res = await as(cookies.admin, 'get', `/admin/systems/${ids.govpay}`);
    const detail = (res.body as { effectiveEmailSender: Effective }).effectiveEmailSender;
    const list = await as(cookies.admin, 'get', '/admin/systems');
    const line = (list.body as { id: string; effectiveEmailSender: Effective }[]).find(
      (system) => system.id === ids.govpay,
    );
    expect(line?.effectiveEmailSender).toEqual(detail);
    return detail;
  }

  it('is the system override, else the institution default, else Avisa default', async () => {
    expect(await effective()).toMatchObject({ address: 'noreply@avisa.gov.st', source: 'avisa' });

    const create = (address: string) =>
      as(cookies.admin, 'post', '/admin/email-senders', {
        address,
        displayName: 'Finanças',
        credentialRef: 'SMTP_FINANCAS',
      });
    const finMail = (await create('financas@avisa.gov.st')).body as { id: string };
    const govpayMail = (await create('govpay@avisa.gov.st')).body as { id: string };
    expect((await create('alguem@gmail.com')).status).toBe(400);

    await as(cookies.admin, 'put', `/admin/institutions/${FIN}/default-email-sender`, {
      emailSenderId: finMail.id,
    });
    expect(await effective()).toMatchObject({
      address: 'financas@avisa.gov.st',
      source: 'institution',
    });

    await as(cookies.admin, 'patch', `/admin/systems/${ids.govpay}`, {
      emailSenderOverrideId: govpayMail.id,
    });
    expect(await effective()).toMatchObject({ address: 'govpay@avisa.gov.st', source: 'system' });

    // An inactive sender is skipped.
    await as(cookies.admin, 'patch', `/admin/email-senders/${govpayMail.id}`, { active: false });
    expect(await effective()).toMatchObject({ source: 'institution' });

    // Avisa's default must be active; it cannot be deactivated while it is the default.
    const inactive = await as(cookies.admin, 'put', '/admin/settings/default-email-sender', {
      emailSenderId: govpayMail.id,
    });
    expect(inactive.status).toBe(400);
    const deactivate = await as(cookies.admin, 'patch', `/admin/email-senders/${ids.avisaMail}`, {
      active: false,
    });
    expect(deactivate.status).toBe(409);

    const before = await auditCount();
    const set = await as(cookies.admin, 'put', '/admin/settings/default-email-sender', {
      emailSenderId: finMail.id,
    });
    expect(set.status).toBe(200);
    const [audit] = await auditSince(before);
    expect(audit).toMatchObject({ action: 'settings.default-email-sender' });
    // Back as it was, for the tests that follow.
    await as(cookies.admin, 'put', '/admin/settings/default-email-sender', {
      emailSenderId: ids.avisaMail,
    });
  });
});

describe('webhook secrets', () => {
  async function signingSecrets(): Promise<number> {
    const client = await pool.connect();
    try {
      return (await pgWebhookRepository().signingSecrets(client, ids.govpay)).length;
    } finally {
      client.release();
    }
  }

  it('returns a rotated secret once, and the old one signs only during the grace period', async () => {
    const path = `/admin/systems/${ids.govpay}/webhook-secrets/rotate`;
    const first = await as(cookies.admin, 'post', path, {});
    expect(first.status).toBe(201);
    expect(first.headers['cache-control']).toBe('no-store');
    const firstBody = first.body as { prefix: string; secret: string };
    expect(firstBody.secret).toEqual(expect.any(String));

    const before = await auditCount();
    const second = await as(cookies.admin, 'post', path, { graceHours: 24 });
    expect(second.status).toBe(201);
    const [audit] = await auditSince(before);
    expect(audit).toMatchObject({ action: 'system.rotate-webhook-secret' });
    expect(JSON.stringify(audit?.diff)).not.toContain((second.body as { secret: string }).secret);

    const list = await as(
      cookies.finManager,
      'get',
      `/admin/systems/${ids.govpay}/webhook-secrets`,
    );
    expect(list.status).toBe(200);
    const secrets = list.body as { prefix: string; expiresAt: string | null; secret?: string }[];
    expect(secrets).toHaveLength(2);
    expect(secrets.some((s) => 'secret' in s)).toBe(false);
    const old = secrets.find((s) => s.prefix === firstBody.prefix);
    const hours = (Date.parse(old?.expiresAt ?? '') - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
    expect(await signingSecrets()).toBe(2);

    // The grace period ends.
    await superuser.query(
      `UPDATE system_webhook_secrets SET created_at = created_at - interval '2 days',
                                           expires_at = now() - interval '1 second'
        WHERE prefix = $1`,
      [firstBody.prefix],
    );
    expect(await signingSecrets()).toBe(1);
  });
});

describe('API keys', () => {
  it('a revoked key is refused at once', async () => {
    const issued = await as(cookies.admin, 'post', `/admin/systems/${ids.govpay}/api-keys`, {
      label: 'produção',
    });
    expect(issued.status).toBe(201);
    expect(issued.headers['cache-control']).toBe('no-store');
    const key = issued.body as { id: string; key: string; prefix: string };
    govpayKey = key.key;

    const notify = () =>
      request(app)
        .post('/notifications')
        .set('X-API-Key', key.key)
        .set('Idempotency-Key', randomUUID())
        .send({
          channels: ['email'],
          recipient: { email: 'joana@example.org' },
          text: { emailSubject: 'Olá', emailText: 'Olá.' },
        });
    expect((await notify()).status).toBe(202);

    const list = await as(cookies.finManager, 'get', `/admin/systems/${ids.govpay}/api-keys`);
    expect(list.body).toEqual([expect.objectContaining({ prefix: key.prefix, state: 'active' })]);
    expect((list.body as { lastUsedAt: string | null }[])[0]?.lastUsedAt).not.toBeNull();
    expect(JSON.stringify(list.body)).not.toContain(key.key);

    const before = await auditCount();
    const revoked = await as(
      cookies.admin,
      'post',
      `/admin/systems/${ids.govpay}/api-keys/${key.id}/revoke`,
    );
    expect(revoked.status).toBe(204);
    expect((await notify()).status).toBe(401);
    const [audit] = await auditSince(before);
    expect(audit).toMatchObject({ action: 'api-key.revoke', institution_id: FIN });

    // A new key for the rest of the tests, and one for SIHS.
    govpayKey = (
      (await as(cookies.admin, 'post', `/admin/systems/${ids.govpay}/api-keys`, { label: 'b' }))
        .body as { key: string }
    ).key;
    sihsKey = (
      (await as(cookies.admin, 'post', `/admin/systems/${ids.sihs}/api-keys`, { label: 'b' }))
        .body as { key: string }
    ).key;
  });
});

describe('notifications', () => {
  it("a manager cannot read another institution's notifications (404)", async () => {
    const send = (apiKey: string) =>
      request(app)
        .post('/notifications')
        .set('X-API-Key', apiKey)
        .set('Idempotency-Key', randomUUID())
        .send({
          channels: ['email'],
          recipient: { email: 'Maria.Santos@example.org' },
          text: { emailSubject: 'Consulta', emailText: 'A sua consulta é amanhã.' },
        });
    const own = (await send(govpayKey)).body as { id: string };
    const other = (await send(sihsKey)).body as { id: string };

    const search = await as(cookies.finManager, 'post', '/admin/notifications/search', {
      recipient: 'maria.santos@example.org',
    });
    expect(search.status).toBe(200);
    const items = (search.body as { items: { id: string; recipient: { email: string } }[] }).items;
    expect(items.map((i) => i.id)).toEqual([own.id]);
    expect(items[0]?.recipient.email).toBe('m***@example.org');
    expect(JSON.stringify(search.body)).not.toContain('consulta é amanhã');

    const bySystem = await as(cookies.finManager, 'post', '/admin/notifications/search', {
      systemId: ids.sihs,
    });
    expect((bySystem.body as { items: unknown[] }).items).toEqual([]);

    expect((await as(cookies.finManager, 'get', `/admin/notifications/${other.id}`)).status).toBe(
      404,
    );
    const detail = await as(cookies.finManager, 'get', `/admin/notifications/${own.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ id: own.id });
    expect(Array.isArray((detail.body as { events: unknown }).events)).toBe(true);
    expect((await as(cookies.admin, 'get', `/admin/notifications/${other.id}`)).status).toBe(200);
  });

  it('finds a recipient by its hash once the content is purged', async () => {
    const sent = await request(app)
      .post('/notifications')
      .set('X-API-Key', govpayKey)
      .set('Idempotency-Key', randomUUID())
      .send({
        channels: ['email'],
        recipient: { email: 'purgada@example.org' },
        text: { emailSubject: 'Aviso', emailText: 'Texto.' },
      });
    expect(sent.status).toBe(202);
    const id = (sent.body as { id: string }).id;
    // Its retention over, then what the purge job does (retention/purge.ts): the key never
    // reaches PostgreSQL.
    await superuser.query(
      `UPDATE notification_contents SET purge_after = now() - interval '1 day'
        WHERE notification_id = $1`,
      [id],
    );
    await pool.query(`SELECT * FROM retention_purge_apply($1::uuid[], $2::text[], $3::text[])`, [
      [id],
      [null],
      [recipientHash(HASH_KEY, 'purgada@example.org')],
    ]);
    const stored = await one<{ recipient_email: string }>(
      'SELECT recipient_email FROM notifications WHERE id = $1',
      [id],
    );
    expect(stored.recipient_email).not.toBe('purgada@example.org');

    const search = await as(cookies.finManager, 'post', '/admin/notifications/search', {
      recipient: 'Purgada@Example.org',
    });
    expect(search.status).toBe(200);
    const items = (search.body as { items: { id: string; recipient: { email: string } }[] }).items;
    expect(items.map((i) => i.id)).toEqual([id]);
    expect(JSON.stringify(search.body)).not.toContain('purgada@example.org');
  });

  it('shows SMS parts, and the webhook calls that reported each event', async () => {
    const sent = await request(app)
      .post('/notifications')
      .set('X-API-Key', govpayKey)
      .set('Idempotency-Key', randomUUID())
      .send({
        channels: ['sms'],
        recipient: { phone: '+2399912345' },
        text: { sms: 'Aviso.' },
      });
    expect(sent.status).toBe(202);
    const id = (sent.body as { id: string }).id;
    const event = await one<{ id: string }>(
      `SELECT e.id FROM delivery_events e JOIN deliveries d ON d.id = e.delivery_id
        WHERE d.notification_id = $1`,
      [id],
    );
    // As the webhook worker records them (webhooks/repository.ts), as the superuser: the
    // app may only insert, and these rows need no worker here.
    const dispatch = (
      await superuser.query<{ id: string }>(
        `INSERT INTO webhook_dispatches (delivery_event_id, notification_id, url, status, attempts)
         VALUES ($1, $2, 'https://govpay.gov.st/hooks?token=segredo', 'failed', 2) RETURNING id`,
        [event.id, id],
      )
    ).rows[0]?.id;
    await superuser.query(
      `INSERT INTO webhook_attempts (dispatch_id, attempt, started_at, duration_ms, response_status, error)
       VALUES ($1, 1, '2026-12-15T10:00:00Z', 120, 500, 'HTTP_500'),
              ($1, 2, '2026-12-15T10:01:00Z', 10000, NULL, 'TIMEOUT')`,
      [dispatch],
    );
    await superuser.query(`UPDATE deliveries SET sms_parts = 2 WHERE notification_id = $1`, [id]);

    const detail = await as(cookies.finManager, 'get', `/admin/notifications/${id}`);
    expect(detail.status).toBe(200);
    const body = detail.body as {
      deliveries: { smsParts: number | null }[];
      events: { webhook: unknown }[];
    };
    expect(body.deliveries[0]?.smsParts).toBe(2);
    expect(body.events[0]?.webhook).toEqual({
      status: 'failed',
      attempts: [
        {
          attempt: 1,
          startedAt: '2026-12-15T10:00:00.000Z',
          durationMs: 120,
          responseStatus: 500,
          error: 'HTTP_500',
        },
        {
          attempt: 2,
          startedAt: '2026-12-15T10:01:00.000Z',
          durationMs: 10000,
          responseStatus: null,
          error: 'TIMEOUT',
        },
      ],
    });
    // The system's webhook URL is its configuration, and may carry a token.
    expect(JSON.stringify(detail.body)).not.toContain('segredo');
  });
});

describe('overview', () => {
  it("counts today's deliveries per channel, and lists the systems near a daily limit", async () => {
    const before = await as(cookies.finManager, 'get', '/admin/overview');
    expect(before.status).toBe(200);
    // GovPay (FIN) used 85% of its e-mails today; SIHS (SAU) 90%.
    await superuser.query(
      `INSERT INTO usage_daily (day, system_id, institution_id, emails)
       VALUES ((now() AT TIME ZONE 'UTC')::date, $1, $2, 850 - $3),
              ((now() AT TIME ZONE 'UTC')::date, $4, $5, 900)
       ON CONFLICT (day, system_id, institution_id) DO UPDATE SET emails = EXCLUDED.emails`,
      [
        ids.govpay,
        FIN,
        (
          await one<{ n: number }>(
            'SELECT COALESCE(sum(emails), 0)::int AS n FROM usage_pending WHERE system_id = $1',
            [ids.govpay],
          )
        ).n,
        ids.sihs,
        SAU,
      ],
    );
    const failed = await one<{ n: number }>(
      `SELECT count(*)::int AS n FROM deliveries d JOIN notifications n ON n.id = d.notification_id
         JOIN systems y ON y.id = n.system_id
        WHERE y.institution_id = $1 AND d.status = 'failed'
          AND n.created_at >= (now() AT TIME ZONE 'UTC')::date::timestamp AT TIME ZONE 'UTC'`,
      [FIN],
    );

    const fin = await as(cookies.finManager, 'get', '/admin/overview');
    expect(fin.status).toBe(200);
    const body = fin.body as {
      channels: { channel: string; total: number; failed: number; failureRate: number | null }[];
      alertPercent: number;
      systemsNearLimit: { system: { id: string }; limit: string; percent: number }[];
    };
    expect(body.channels.map((c) => c.channel)).toEqual(['sms', 'email', 'inapp']);
    const email = body.channels.find((c) => c.channel === 'email');
    expect(email?.total).toBeGreaterThanOrEqual(3);
    expect(email?.failed).toBe(failed.n);
    expect(email?.failureRate).toBe(failed.n / (email?.total ?? 1));
    expect(body.channels.find((c) => c.channel === 'inapp')).toMatchObject({
      total: 0,
      failureRate: null,
    });
    expect(body.alertPercent).toBe(80);
    // Only the manager's own institution.
    expect(body.systemsNearLimit).toEqual([
      expect.objectContaining({
        system: expect.objectContaining({ id: ids.govpay }) as unknown,
        limit: 'emails-per-day',
        used: 850,
        max: 1000,
        percent: 85,
      }),
    ]);

    const all = await as(cookies.admin, 'get', '/admin/overview');
    const near = (all.body as typeof body).systemsNearLimit;
    expect(near.map((s) => [s.system.id, s.percent])).toEqual([
      [ids.sihs, 90],
      [ids.govpay, 85],
    ]);
  });
});

describe('activity', () => {
  interface ActivityBody {
    from: string;
    to: string;
    granularity: string;
    totals: { total: number; delivered: number; failed: number; queued: number };
    previous: { from: string; to: string; total: number };
    channels: { channel: string; total: number }[];
    series: { start: string; byChannel: { email: number }; delivered: number; failed: number }[];
    topSystems: { system: { id: string }; total: number; failed: number }[];
    failureReasons: { code: string | null; count: number }[];
  }

  /** A notification sent through the API, then moved to `at` with this e-mail outcome. */
  async function sentAt(apiKey: string, at: string, status: string, lastError: string | null) {
    const res = await request(app)
      .post('/notifications')
      .set('X-API-Key', apiKey)
      .set('Idempotency-Key', randomUUID())
      .send({
        channels: ['email'],
        recipient: { email: 'atividade@example.org' },
        text: { emailSubject: 'Aviso', emailText: 'Texto.' },
      });
    expect(res.status).toBe(202);
    const id = (res.body as { id: string }).id;
    await superuser.query('UPDATE notifications SET created_at = $2 WHERE id = $1', [id, at]);
    // With the timestamp each status requires (deliveries_status_timestamps).
    await superuser.query(
      `UPDATE deliveries
          SET status = $2::delivery_status, last_error = $3,
              sent_at = CASE WHEN $2 IN ('sent', 'delivered') THEN $4::timestamptz END,
              delivered_at = CASE WHEN $2 = 'delivered' THEN $4::timestamptz END,
              failed_at = CASE WHEN $2 = 'failed' THEN $4::timestamptz END
        WHERE notification_id = $1`,
      [id, status, lastError, at],
    );
  }

  beforeAll(async () => {
    // January 2026: no other test sends then.
    await sentAt(govpayKey, '2026-01-10T09:15:00Z', 'delivered', null);
    await sentAt(govpayKey, '2026-01-10T09:40:00Z', 'failed', 'SMTP_550');
    await sentAt(govpayKey, '2026-01-11T15:00:00Z', 'failed', 'SMTP_550');
    await sentAt(sihsKey, '2026-01-11T16:00:00Z', 'delivered', null);
    // The period before 10-11 January is 8-9 January.
    await sentAt(govpayKey, '2026-01-09T12:00:00Z', 'sent', null);
  });

  const get = (cookie: string, query: string) =>
    as(cookie, 'get', `/admin/activity?${query}`) as Promise<{
      status: number;
      body: ActivityBody;
    }>;

  it('counts an admin every institution, by day, with the period before', async () => {
    const res = await get(cookies.admin, 'from=2026-01-10&to=2026-01-11');
    expect(res.status).toBe(200);
    const body = res.body;
    expect(body).toMatchObject({ from: '2026-01-10', to: '2026-01-11', granularity: 'day' });
    expect(body.totals).toMatchObject({ total: 4, delivered: 2, failed: 2 });
    expect(body.previous).toEqual({
      from: '2026-01-08',
      to: '2026-01-09',
      total: 1,
      delivered: 0,
      failed: 0,
      smsParts: 0,
    });
    expect(body.channels.map((c) => [c.channel, c.total])).toEqual([
      ['sms', 0],
      ['email', 4],
      ['inapp', 0],
    ]);
    expect(body.series).toEqual([
      { start: '2026-01-10', byChannel: { sms: 0, email: 2, inapp: 0 }, delivered: 1, failed: 1 },
      { start: '2026-01-11', byChannel: { sms: 0, email: 2, inapp: 0 }, delivered: 1, failed: 1 },
    ]);
    expect(body.topSystems.map((s) => [s.system.id, s.total, s.failed])).toEqual([
      [ids.govpay, 3, 2],
      [ids.sihs, 1, 0],
    ]);
    expect(body.failureReasons).toEqual([{ code: 'SMTP_550', count: 2 }]);
  });

  it("counts an admin's test sends, as the delivery log and the usage report do", async () => {
    await sentAt(govpayKey, '2026-02-03T10:00:00Z', 'delivered', null);
    await superuser.query(
      `UPDATE notifications
          SET is_test = true, test_requested_by = 'admin-1', origin = 'dashboard'
        WHERE created_at = '2026-02-03T10:00:00Z'`,
    );
    const { body } = await get(cookies.admin, 'from=2026-02-03&to=2026-02-03');
    expect(body.totals).toMatchObject({ total: 1, delivered: 1 });
  });

  it('gives one day by hour, every hour included', async () => {
    const { body } = await get(cookies.admin, 'from=2026-01-10&to=2026-01-10');
    expect(body.granularity).toBe('hour');
    expect(body.series).toHaveLength(24);
    expect(body.series[0]?.start).toBe('2026-01-10T00:00:00Z');
    expect(body.series[9]).toMatchObject({
      start: '2026-01-10T09:00:00Z',
      delivered: 1,
      failed: 1,
    });
    expect(body.series.filter((b) => b.byChannel.email > 0)).toHaveLength(1);
  });

  it('keeps a manager to their institution, whatever they ask; filters by system', async () => {
    const own = await get(cookies.finManager, `from=2026-01-10&to=2026-01-11&institutionId=${SAU}`);
    expect(own.status).toBe(200);
    // Their scope and the filter for another institution leave nothing.
    expect(own.body.totals.total).toBe(0);
    const fin = await get(cookies.finManager, 'from=2026-01-10&to=2026-01-11');
    expect(fin.body.totals.total).toBe(3);
    expect(fin.body.topSystems.map((s) => s.system.id)).toEqual([ids.govpay]);

    const sihs = await get(cookies.admin, `from=2026-01-10&to=2026-01-11&systemId=${ids.sihs}`);
    expect(sihs.body.totals).toMatchObject({ total: 1, delivered: 1 });
  });

  it('refuses a period backwards or longer than a year', async () => {
    expect((await get(cookies.admin, 'from=2026-01-11&to=2026-01-10')).status).toBe(400);
    expect((await get(cookies.admin, 'from=2025-01-01&to=2026-01-10')).status).toBe(400);
    expect((await get(cookies.admin, 'from=10-01-2026')).status).toBe(400);
  });

  it('defaults to the last 7 days, by day', async () => {
    const { body } = await get(cookies.admin, '');
    expect(body.granularity).toBe('day');
    expect(body.series).toHaveLength(7);
    expect(body.to).toBe(new Date().toISOString().slice(0, 10));
  });
});

describe('templates', () => {
  const definition = {
    variables: [{ name: 'nome', type: 'string', example: 'Joana' }],
    emailSubject: 'Olá {{nome}}',
    emailText: 'Bom dia, {{nome}}.',
  };
  let templateId = '';

  it('a manager creates a draft for their own system, not for another', async () => {
    const other = await as(cookies.finManager, 'post', '/admin/templates', {
      systemId: ids.sihs,
      key: 'aviso',
      definition,
      publish: false,
    });
    expect(other.status).toBe(404);

    const before = await auditCount();
    const created = await as(cookies.finManager, 'post', '/admin/templates', {
      systemId: ids.govpay,
      key: 'aviso',
      definition,
      publish: false,
    });
    expect(created.status).toBe(201);
    templateId = (created.body as { id: string }).id;
    expect(created.body).toMatchObject({ currentVersion: null, draftVersion: 1 });
    const [audit] = await auditSince(before);
    expect(audit).toMatchObject({
      action: 'template.create',
      actor_profile: 'institution-manager',
    });
  });

  it('previews a base template as it would reach the device, in a system it may see', async () => {
    const sms = await as(cookies.finManager, 'get', '/admin/base-templates/sms-aviso/preview');
    expect(sms.status).toBe(200);
    expect(sms.body).toMatchObject({ channels: ['sms'], sms: { parts: 1 } });
    expect((sms.body as { sms: { text: string } }).sms.text).toMatch(/^MinFinancas: /);

    const inapp = await as(cookies.finManager, 'get', '/admin/base-templates/app-alerta/preview');
    expect(inapp.body).toMatchObject({ channels: ['inapp'], inapp: { title: 'SMS não entregue' } });

    const neutral = await as(
      cookies.finManager,
      'get',
      '/admin/base-templates/aviso-simples/preview',
    );
    expect(neutral.status).toBe(200);
    expect((neutral.body as { email: { html: string } }).email.html).toContain('A sua instituição');

    const own = await as(
      cookies.finManager,
      'get',
      `/admin/base-templates/aviso-simples/preview?systemId=${ids.govpay}`,
    );
    expect(own.status).toBe(200);
    expect((own.body as { email: { html: string } }).email.html).not.toContain('A sua instituição');

    const other = await as(
      cookies.finManager,
      'get',
      `/admin/base-templates/aviso-simples/preview?systemId=${ids.sihs}`,
    );
    expect(other.status).toBe(404);
    expect(
      (await as(cookies.finManager, 'get', '/admin/base-templates/nao-existe/preview')).status,
    ).toBe(404);
  });

  it('refuses a version whose sample values do not render', async () => {
    const res = await as(cookies.finManager, 'post', `/admin/templates/${templateId}/versions`, {
      definition: { ...definition, variables: [{ name: 'nome', type: 'number', example: 'x' }] },
    });
    expect(res.status).toBe(400);
  });

  it('publishes a draft once; a published version never changes', async () => {
    const path = `/admin/templates/${templateId}/versions/1/publish`;
    expect((await as(cookies.finManager, 'post', path)).status).toBe(200);
    expect((await as(cookies.finManager, 'post', path)).status).toBe(409);

    const v2 = await as(cookies.finManager, 'post', `/admin/templates/${templateId}/versions`, {
      definition: { ...definition, emailText: 'Boa tarde, {{nome}}.' },
    });
    expect(v2.status).toBe(201);
    const v1 = await as(cookies.finManager, 'get', `/admin/templates/${templateId}/versions/1`);
    expect(v1.body).toMatchObject({ definition: { emailText: 'Bom dia, {{nome}}.' } });

    // avisa_app may set published_at, and nothing else.
    await expect(
      pool.query(`UPDATE template_versions SET email_text = 'x' WHERE template_id = $1`, [
        templateId,
      ]),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('test-sends to the caller only, with no webhook, up to the daily limit', async () => {
    const path = `/admin/templates/${templateId}/test-send`;
    const first = await as(cookies.finManager, 'post', path, { channel: 'email' });
    expect(first.status).toBe(202);
    expect(first.body).toMatchObject({ sentTo: 'g***@financas.gov.st', remainingToday: 1 });
    const id = (first.body as { notification: { id: string } }).notification.id;

    const row = await one<{ is_test: boolean; test_requested_by: string; email: string }>(
      'SELECT is_test, test_requested_by, recipient_email AS email FROM notifications WHERE id = $1',
      [id],
    );
    expect(row).toEqual({
      is_test: true,
      test_requested_by: 'gestor-fin',
      email: 'gestora@financas.gov.st',
    });
    const client = await pool.connect();
    try {
      expect(await pgWebhookRepository().webhookUrlFor(client, id)).toBeNull();
    } finally {
      client.release();
    }

    // A draft (not saved), then the limit.
    const draft = await as(cookies.finManager, 'post', path, {
      channel: 'email',
      definition: { ...definition, emailSubject: 'Rascunho {{nome}}' },
    });
    expect(draft.status).toBe(202);
    expect((await as(cookies.finManager, 'post', path, { channel: 'email' })).status).toBe(429);

    // Without an e-mail in Autentica, or for SMS: nowhere to send.
    expect((await as(cookies.admin, 'post', path, { channel: 'email' })).status).toBe(409);
    expect((await as(cookies.finManager, 'post', path, { channel: 'sms' })).status).toBe(409);
    // Another institution's template.
    expect((await as(cookies.sauManager, 'post', path, { channel: 'email' })).status).toBe(404);
  });
});

describe('audit log', () => {
  it('avisa_app may only insert and select', async () => {
    await expect(pool.query('UPDATE admin_audit_log SET action = action')).rejects.toMatchObject({
      code: '42501',
    });
    await expect(pool.query('DELETE FROM admin_audit_log')).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('a refused write leaves no row', async () => {
    const before = await auditCount();
    await as(cookies.finManager, 'patch', `/admin/systems/${ids.govpay}`, { smsDailyLimit: 1 });
    await as(cookies.admin, 'post', '/admin/systems', {
      name: 'govpay',
      displayName: 'Duplicado',
      institutionId: FIN,
    });
    expect(await auditCount()).toBe(before);
  });

  interface AuditEntryBody {
    id: string;
    actor: { sub: string; name: string | null; profile: string };
    action: string;
    target: { type: string; id: string | null };
    institution: { id: string; name: string | null } | null;
    diff: Record<string, unknown>;
  }
  interface AuditPageBody {
    items: AuditEntryBody[];
    nextCursor: string | null;
  }

  /** Probe rows: one for Finanças, one for Saúde, one for all of Avisa (no institution). */
  const probes = { fin: '', sau: '', all: '' };

  async function probe(targetId: string, institutionId: string | null): Promise<string> {
    return (
      await one<{ id: string }>(
        `INSERT INTO admin_audit_log
           (actor_sub, actor_profile, action, target_type, target_id, institution_id, diff)
         VALUES ('admin-1', 'admin', 'probe.write', 'probe', $1, $2, '{}') RETURNING id::text`,
        [targetId, institutionId],
      )
    ).id;
  }

  beforeAll(async () => {
    probes.fin = await probe('p-fin', FIN);
    probes.sau = await probe('p-sau', SAU);
    probes.all = await probe('p-all', null);
  });

  const page = async (cookie: string, query: string): Promise<AuditPageBody> => {
    const res = await as(cookie, 'get', `/admin/audit?${query}`);
    expect(res.status).toBe(200);
    return res.body as AuditPageBody;
  };
  const targets = (body: AuditPageBody) => body.items.map((item) => item.target.id);

  it('records who made a change, by name, and reads it back', async () => {
    const write = await as(cookies.admin, 'patch', `/admin/systems/${ids.govpay}`, {
      smsDailyLimit: 777,
    });
    expect(write.status).toBe(200);

    const body = await page(cookies.admin, `targetType=system&targetId=${ids.govpay}&limit=1`);
    const govpay = await one<{ display_name: string }>(
      'SELECT display_name FROM systems WHERE id = $1',
      [ids.govpay],
    );
    expect(body.items[0]).toMatchObject({
      action: 'system.update',
      actor: { sub: 'admin-1', name: 'Pessoa de Teste', profile: 'admin' },
      target: { type: 'system', id: ids.govpay, name: govpay.display_name },
      institution: { id: FIN },
      diff: { smsDailyLimit: { to: 777 } },
    });
    expect(typeof body.items[0]?.institution?.name).toBe('string');
  });

  it('an admin sees every institution and what belongs to none', async () => {
    expect(targets(await page(cookies.admin, 'targetType=probe'))).toEqual([
      'p-all',
      'p-sau',
      'p-fin',
    ]);
    expect(targets(await page(cookies.admin, `targetType=probe&institutionId=${SAU}`))).toEqual([
      'p-sau',
    ]);
    const all = await as(cookies.admin, 'get', `/admin/audit/${probes.all}`);
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({
      id: probes.all,
      institution: null,
      target: { type: 'probe', id: 'p-all', name: null },
    });
  });

  it('names a person in entries written without their name, from what Avisa knows', async () => {
    // The probes were written by admin-1 without a name; admin-1's later write has one.
    const probesPage = await page(cookies.admin, 'targetType=probe');
    for (const item of probesPage.items) {
      expect(item.actor).toEqual({ sub: 'admin-1', name: 'Pessoa de Teste', profile: 'admin' });
    }
    // Nobody Avisa knows: no name.
    const { id: ghost } = await one<{ id: string }>(
      `INSERT INTO admin_audit_log (actor_sub, actor_profile, action, target_type, diff)
       VALUES ('ninguem-1', 'admin', 'ghost.write', 'ghost', '{}') RETURNING id::text`,
    );
    const body = await as(cookies.admin, 'get', `/admin/audit/${ghost}`);
    expect(body.body).toMatchObject({ actor: { sub: 'ninguem-1', name: null } });
  });

  it('a manager sees only their institution, whatever they ask for', async () => {
    expect(targets(await page(cookies.finManager, 'targetType=probe'))).toEqual(['p-fin']);
    expect(targets(await page(cookies.sauManager, 'targetType=probe'))).toEqual(['p-sau']);
    expect(
      targets(await page(cookies.finManager, `targetType=probe&institutionId=${SAU}`)),
    ).toEqual([]);

    // Their whole log: nothing of another institution, nothing global.
    let cursor: string | null = null;
    do {
      const body: AuditPageBody = await page(
        cookies.finManager,
        `limit=200${cursor === null ? '' : `&cursor=${cursor}`}`,
      );
      for (const item of body.items) expect(item.institution?.id).toBe(FIN);
      cursor = body.nextCursor;
    } while (cursor !== null);

    expect((await as(cookies.finManager, 'get', `/admin/audit/${probes.fin}`)).status).toBe(200);
    expect((await as(cookies.finManager, 'get', `/admin/audit/${probes.sau}`)).status).toBe(404);
    expect((await as(cookies.finManager, 'get', `/admin/audit/${probes.all}`)).status).toBe(404);
  });

  it('pages newest first with a cursor', async () => {
    const first = await page(cookies.admin, 'targetType=probe&limit=2');
    expect(targets(first)).toEqual(['p-all', 'p-sau']);
    expect(first.nextCursor).not.toBeNull();
    const second = await page(
      cookies.admin,
      `targetType=probe&limit=2&cursor=${first.nextCursor ?? ''}`,
    );
    expect(targets(second)).toEqual(['p-fin']);
    expect(second.nextCursor).toBeNull();
  });

  it('filters by action, person and period', async () => {
    expect(targets(await page(cookies.admin, 'action=probe.write'))).toEqual([
      'p-all',
      'p-sau',
      'p-fin',
    ]);
    expect((await page(cookies.admin, 'actorSub=gestor-sau&targetType=probe')).items).toEqual([]);
    const future = encodeURIComponent(new Date(Date.now() + 60_000).toISOString());
    expect((await page(cookies.admin, `from=${future}`)).items).toEqual([]);
  });

  it('refuses bad input and people without a profile', async () => {
    expect((await as(cookies.admin, 'get', '/admin/audit?cursor=nope')).status).toBe(400);
    expect((await as(cookies.admin, 'get', '/admin/audit?limit=0')).status).toBe(400);
    expect(
      (
        await as(
          cookies.admin,
          'get',
          '/admin/audit?from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z',
        )
      ).status,
    ).toBe(400);
    expect((await as(cookies.admin, 'get', '/admin/audit/abc')).status).toBe(400);
    expect((await as(cookies.admin, 'get', '/admin/audit/999999999')).status).toBe(404);
    expect((await as(cookies.nobody, 'get', '/admin/audit')).status).toBe(403);
  });
});
