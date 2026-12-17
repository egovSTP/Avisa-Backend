/**
 * Confidential messages (T9.2, ADR 0011) end to end, against a real PostgreSQL set up like
 * production (migrations as avisa_migrator, the API and the worker as avisa_app): the
 * dashboard send, the worker (SMS and e-mail notice through fake providers, the real
 * inbox), the person's inbox on /me, key rotation and the purge. Above all, it proves that
 * nothing of the message is stored in clear: every table and every log line is searched.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import pg from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { createAuthenticators } from '../../src/auth/authenticators.js';
import { CSRF_HEADER } from '../../src/auth/csrf.js';
import type { UserPrincipal } from '../../src/auth/principal.js';
import { newSessionId, SESSION_COOKIE, sessionKey } from '../../src/auth/session-cookies.js';
import { defaultFakeResult, fakeChannelHandlers } from '../../src/channels/fake.js';
import type { DeliveryToSend } from '../../src/channels/handler.js';
import { inboxHandler } from '../../src/channels/inapp/inbox-handler.js';
import { createPool } from '../../src/db/pool.js';
import { createFeatures } from '../../src/features.js';
import { pgApiKeyRepository } from '../../src/modules/api-keys/repository.js';
import type { NewSession } from '../../src/modules/auth/repository.js';
import {
  parseContentKeyring,
  type ContentKeyring,
} from '../../src/modules/confidential/content-cipher.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import {
  deliveryProcessor,
  type DeliveryProcessor,
} from '../../src/modules/deliveries/processor.js';
import { pgDeliveryRepository } from '../../src/modules/deliveries/repository.js';
import { deliveryStateMachine } from '../../src/modules/deliveries/state-machine.js';
import { keycloakAdminClient } from '../../src/modules/groups/keycloak-admin.js';
import { inboxEventBus } from '../../src/modules/inbox/events.js';
import { pgMeInboxRepository } from '../../src/modules/inbox/me-repository.js';
import { pgInboxRepository } from '../../src/modules/inbox/repository.js';
import { meInboxService } from '../../src/modules/inbox/service.js';
import { institutionSync } from '../../src/modules/institutions/sync.js';
import { dashboardSends } from '../../src/modules/notifications/dashboard.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import { notificationService } from '../../src/modules/notifications/service.js';
import { peopleService } from '../../src/modules/people/service.js';
import { parseRecipientHashKey } from '../../src/modules/retention/recipient-hash.js';
import { retentionPurge } from '../../src/modules/retention/purge.js';
import { senderAdminService } from '../../src/modules/senders/admin.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import { pgSuppressionLookup } from '../../src/modules/suppressions/repository.js';
import { systemService } from '../../src/modules/systems/service.js';
import { templateAdminService } from '../../src/modules/templates/admin.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import { webhookSecretService } from '../../src/modules/webhooks/secret-service.js';
import { parseMasterKey } from '../../src/modules/webhooks/secrets.js';
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { pgBossDeliveryQueue, type DeliveryChannel } from '../../src/queue/delivery-queue.js';
import {
  testApiKeyConfig,
  testAutenticaConfig,
  TEST_ROLES,
  unusedKeySet,
} from '../support/auth.js';
import { fakeKeycloak, FAKE_KEYCLOAK_CONFIG } from '../support/keycloak-admin-fake.js';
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
const INBOX_URL = 'https://avisa.gov.st/mensagens';
const ANA = { id: 'user-ana', email: 'ana.costa@inic.gov.st', phone: '+2399912345' }; // Finanças
const RUI = { id: 'user-rui', email: 'rui.neto@saude.gov.st' }; // Saúde
const NOEMAIL = { id: 'user-sem-email' }; // Finanças, no e-mail in Autentica

/**
 * The message's own words (the variables' values, and free text): none may be found in any
 * table or log line. Each is distinctive enough that a hit can only be a leak. The template
 * itself is the system's configuration, stored in clear like any template.
 */
const SECRET = {
  subject: 'Reservada Zebra',
  text: 'Processo disciplinar arquivado Quokka',
  ref: 'ornitorrinco-4471',
  freeText: 'Texto livre confidencial Capivara',
  freeTitle: 'Titulo livre reservado Axolote',
};
const RENDERED = {
  title: `Decisão: ${SECRET.subject}`,
  body: SECRET.text,
  link: `https://processos.gov.st/p/${SECRET.ref}`,
};

const keyA = randomBytes(32).toString('base64');
const keyB = randomBytes(32).toString('base64');
const keyring: ContentKeyring = parseContentKeyring(keyA);

let database: TestDatabase;
let superuser: pg.Client;
let pool: pg.Pool;
let queue: QueueRuntime;
let logs: CapturedLogs;
let sessions: MemorySessions;
let app: Express;
let processor: DeliveryProcessor;
/** What the fake SMS and e-mail providers were given, per delivery id. */
const handed = new Map<string, DeliveryToSend>();

const cookies = { admin: '', finManager: '', sauManager: '', ana: '', rui: '' };
const systems = { fin: '', sau: '' };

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

async function newSystem(institutionId: string, displayName: string): Promise<string> {
  const name = `sys-${randomBytes(4).toString('hex')}`;
  const { id } = await one<{ id: string }>(
    `INSERT INTO systems (name, display_name, institution_id) VALUES ($1, $2, $3) RETURNING id`,
    [name, displayName, institutionId],
  );
  const sender = await one<{ id: string }>(
    'INSERT INTO sms_senders (name) VALUES ($1) RETURNING id',
    [`S${randomBytes(3).toString('hex')}`.toUpperCase()],
  );
  await pool.query('INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)', [
    id,
    sender.id,
  ]);
  await pool.query('UPDATE systems SET default_sms_sender_id = $1 WHERE id = $2', [sender.id, id]);
  const template = await one<{ id: string }>(
    `INSERT INTO templates (system_id, key) VALUES ($1, 'decisao') RETURNING id`,
    [id],
  );
  await pool.query(
    `INSERT INTO template_versions (template_id, system_id, version, variables, inapp_title,
                                    inapp_body, inapp_link)
     VALUES ($1, $2, 1, '[{"name": "assunto"}, {"name": "texto"}, {"name": "ref"}]',
             'Decisão: {{assunto}}', '{{texto}}', 'https://processos.gov.st/p/{{ref}}')`,
    [template.id, id],
  );
  return id;
}

/** A confidential send to Ana: the template, her inbox, a notice by e-mail and SMS. */
function confidentialBody(systemId: string, overrides: Record<string, unknown> = {}) {
  return {
    systemId,
    idempotencyKey: randomUUID(),
    confidential: true,
    channels: ['inapp', 'email', 'sms'],
    recipient: { userId: ANA.id, phone: ANA.phone },
    template: { key: 'decisao' },
    variables: { assunto: SECRET.subject, texto: SECRET.text, ref: SECRET.ref },
    ...overrides,
  };
}

const idOf = (res: { body: unknown }): string => (res.body as { id: string }).id;

/** Runs every delivery of the notification once, as the worker would. */
async function deliver(notificationId: string): Promise<void> {
  const { rows } = await pool.query<{ id: string; channel: DeliveryChannel }>(
    `SELECT id, channel FROM deliveries WHERE notification_id = $1 ORDER BY channel`,
    [notificationId],
  );
  for (const delivery of rows) {
    await processor.process({
      id: randomUUID(),
      data: { deliveryId: delivery.id, notificationId, channel: delivery.channel },
      retryCount: 0,
      retryLimit: 3,
      signal: new AbortController().signal,
    });
  }
}

async function inboxItemOf(notificationId: string, userId = ANA.id) {
  return one<{
    id: string;
    title: string | null;
    body: string | null;
    link: string | null;
    confidential: boolean;
    sealed: Buffer | null;
    key_id: string | null;
    opened_at: Date | null;
    read_at: Date | null;
  }>(
    `SELECT id, title, body, link, confidential, sealed, key_id, opened_at, read_at
       FROM inbox_items WHERE notification_id = $1 AND user_id = $2`,
    [notificationId, userId],
  );
}

/**
 * Every row of every table Avisa and pg-boss keep, as text (bytea in hex): what a database
 * dump would hold.
 */
async function everythingStored(): Promise<string> {
  const tables = await superuser.query<{ schemaname: string; tablename: string }>(
    `SELECT schemaname, tablename FROM pg_tables
      WHERE schemaname IN ('public', 'pgboss') ORDER BY 1, 2`,
  );
  const parts: string[] = [];
  for (const { schemaname, tablename } of tables.rows) {
    const rows = await superuser.query<{ row: string }>(
      `SELECT t::text AS row FROM ${pg.escapeIdentifier(schemaname)}.${pg.escapeIdentifier(tablename)} t`,
    );
    for (const { row } of rows.rows) parts.push(row);
  }
  return parts.join('\n');
}

function expectNoSecretIn(haystack: string): void {
  for (const secret of Object.values(SECRET)) {
    expect(haystack.toLowerCase()).not.toContain(secret.toLowerCase());
  }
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

  const stateMachine = deliveryStateMachine({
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
    stateMachine,
    logger: logs.logger,
    contentRetentionDays: 90,
    contentKeyring: keyring,
    confidentialRetentionDays: 30,
    inboxPageUrl: INBOX_URL,
    inappLinkDomains: ['gov.st'],
  });
  const keycloak = fakeKeycloak({
    clients: [],
    groups: [],
    users: [
      {
        id: ANA.id,
        email: ANA.email,
        firstName: 'Ana',
        lastName: 'Costa',
        attributes: { institutionId: [FIN] },
      },
      { id: RUI.id, email: RUI.email, firstName: 'Rui', attributes: { institutionId: [SAU] } },
      { id: NOEMAIL.id, firstName: 'Sem', attributes: { institutionId: [FIN] } },
      {
        id: 'user-old',
        email: 'old@inic.gov.st',
        enabled: false,
        attributes: { institutionId: [FIN] },
      },
    ],
  });
  const directory = keycloakAdminClient(FAKE_KEYCLOAK_CONFIG, { fetch: keycloak.fetch });

  const handlers = fakeChannelHandlers({
    decide: (delivery) => {
      handed.set(delivery.deliveryId, structuredClone(delivery));
      return Promise.resolve(defaultFakeResult(delivery));
    },
  });
  handlers.inapp = inboxHandler({
    repository: pgInboxRepository(),
    events: inboxEventBus(logs.logger),
    linkDomains: ['gov.st'],
    contentKeyring: keyring,
  });
  processor = deliveryProcessor({
    pool,
    repository: pgDeliveryRepository(),
    stateMachine,
    handlers,
    metrics: deliveryMetrics(),
    logger: logs.logger,
    maxAttempts: { sms: 3, email: 3, inapp: 3 },
    contentKeyring: keyring,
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
      inbox: meInboxService(pgMeInboxRepository(pool), {
        contentKeyring: keyring,
        inboxPageUrl: INBOX_URL,
        logger: logs.logger,
      }),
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
        limits: {
          requestsPerMinute: 1000,
          messagesPerRecipientPerHour: 1000,
          smsPartsPerDay: 1000,
          emailsPerDay: 1000,
        },
        recipientHashKey: null,
        dashboardSends: dashboardSends({
          pool,
          notifications,
          directory,
          institutionAttribute: 'institutionId',
          inboxPageUrl: INBOX_URL,
          logger: logs.logger,
        }),
        people: peopleService({
          pool,
          directory,
          hourlyLimit: 100,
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
  systems.fin = await newSystem(FIN, 'Finanças Digitais');
  systems.sau = await newSystem(SAU, 'Saúde Digital');

  cookies.admin = await signIn({ sub: 'admin-1', name: 'Admin INIC', roles: [TEST_ROLES.admin] });
  cookies.finManager = await signIn({
    sub: 'gestor-fin',
    roles: [TEST_ROLES.institutionManager],
    institutionId: FIN,
  });
  cookies.sauManager = await signIn({
    sub: 'gestor-sau',
    roles: [TEST_ROLES.institutionManager],
    institutionId: SAU,
  });
  cookies.ana = await signIn({ sub: ANA.id, name: 'Ana Costa' });
  cookies.rui = await signIn({ sub: RUI.id, name: 'Rui Neto' });
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await queue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await superuser.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

describe('a confidential send, delivered and read', () => {
  let notificationId = '';

  beforeAll(async () => {
    const res = await as(
      cookies.admin,
      'post',
      '/admin/notifications',
      confidentialBody(systems.fin),
    );
    expect(res.status).toBe(202);
    notificationId = idOf(res);
    await deliver(notificationId);
  });

  it('stores only the ciphertext and its key id, and purges it after 30 days', async () => {
    const content = await one<{
      clear: number;
      sealed: Buffer | null;
      key_id: string | null;
      days: number;
    }>(
      `SELECT num_nonnulls(c.variables, c.sms_text, c.email_subject, c.email_text, c.email_html,
                           c.inapp_title, c.inapp_body, c.inapp_link)::int AS clear,
              c.sealed, c.key_id,
              round(extract(epoch FROM c.purge_after - n.created_at) / 86400)::int AS days
         FROM notification_contents c JOIN notifications n ON n.id = c.notification_id
        WHERE c.notification_id = $1`,
      [notificationId],
    );
    expect(content.clear).toBe(0);
    expect(content.sealed).not.toBeNull();
    expect(content.key_id).toBe(keyring.current.id);
    expect(content.days).toBe(30);

    const notification = await one<{ confidential: boolean; recipient_email: string }>(
      'SELECT confidential, recipient_email FROM notifications WHERE id = $1',
      [notificationId],
    );
    // The notice goes to the address Autentica holds.
    expect(notification).toEqual({ confidential: true, recipient_email: ANA.email });
  });

  it('delivers every channel, the SMS and the e-mail with the fixed notice only', async () => {
    const { rows } = await pool.query<{ id: string; channel: string; status: string }>(
      'SELECT id, channel, status FROM deliveries WHERE notification_id = $1 ORDER BY channel',
      [notificationId],
    );
    expect(rows.map((d) => [d.channel, d.status])).toEqual([
      ['sms', 'sent'],
      ['email', 'sent'],
      ['inapp', 'delivered'],
    ]);
    const sms = handed.get(rows.find((d) => d.channel === 'sms')?.id ?? '');
    const email = handed.get(rows.find((d) => d.channel === 'email')?.id ?? '');
    expect(sms?.content.smsText).toBe(
      `Tem uma nova mensagem de Financas Digitais. Entre no Avisa para a ler: ${INBOX_URL}`,
    );
    expect(email?.recipient.email).toBe(ANA.email);
    expect(email?.content.emailSubject).toBe('Nova mensagem de Finanças Digitais');
    expect(email?.content.emailText).toContain(INBOX_URL);
    // A plain link: no token, no query, no fragment.
    expect(email?.content.emailText).not.toMatch(/mensagens[?#/]/);
    expect(email?.content.emailHtml).toBeNull();
    for (const delivery of [sms, email]) {
      expectNoSecretIn(JSON.stringify(delivery?.content));
    }
  });

  it('seals the inbox item: nothing of it in clear', async () => {
    const item = await inboxItemOf(notificationId);
    expect(item).toMatchObject({ title: null, body: null, link: null, confidential: true });
    expect(item.sealed).not.toBeNull();
    expect(item.key_id).toBe(keyring.current.id);
  });

  it('keeps nothing of the message in clear in any table, nor in any log line', async () => {
    expectNoSecretIn(await everythingStored());
    expectNoSecretIn(logs.text());
  });

  it('lists the item without its content, to its owner only', async () => {
    const ana = await as(cookies.ana, 'get', '/me/notifications');
    expect(ana.status).toBe(200);
    const items = (ana.body as { items: Record<string, unknown>[] }).items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      title: 'Mensagem confidencial de Finanças Digitais',
      body: null,
      link: INBOX_URL,
      confidential: true,
      expired: false,
      openedAt: null,
      readAt: null,
    });
    expectNoSecretIn(JSON.stringify(ana.body));

    const rui = await as(cookies.rui, 'get', '/me/notifications');
    expect((rui.body as { items: unknown[] }).items).toEqual([]);
  });

  it('opens the content for its owner, and records the first opening', async () => {
    const item = await inboxItemOf(notificationId);
    expect((await as(cookies.rui, 'get', `/me/notifications/${item.id}`)).status).toBe(404);

    const first = await as(cookies.ana, 'get', `/me/notifications/${item.id}`);
    expect(first.status).toBe(200);
    expect(first.get('Cache-Control')).toBe('no-store');
    expect(first.body).toMatchObject({
      id: item.id,
      title: RENDERED.title,
      body: RENDERED.body,
      link: RENDERED.link,
      confidential: true,
    });
    const openedAt = (first.body as { openedAt: string }).openedAt;
    expect(openedAt).toEqual(expect.any(String));
    const stored = await inboxItemOf(notificationId);
    expect(stored.opened_at?.toISOString()).toBe(openedAt);
    expect(stored.read_at).not.toBeNull();

    // The first opening stays the first; the list still shows no content.
    const again = await as(cookies.ana, 'get', `/me/notifications/${item.id}`);
    expect((again.body as { openedAt: string }).openedAt).toBe(openedAt);
    const list = await as(cookies.ana, 'get', '/me/notifications');
    expect((list.body as { items: { body: unknown; openedAt: unknown }[] }).items[0]).toMatchObject(
      { body: null, openedAt },
    );
    // Opening it logged nothing of it either.
    expectNoSecretIn(logs.text());
  });

  it('never gives a State portal the content, and does not count as opening', async () => {
    const res = await as(
      cookies.admin,
      'post',
      '/admin/notifications',
      confidentialBody(systems.fin, { channels: ['inapp'], recipient: { userId: ANA.id } }),
    );
    const id = idOf(res);
    await deliver(id);
    const item = await inboxItemOf(id);
    const inbox = meInboxService(pgMeInboxRepository(pool), {
      contentKeyring: keyring,
      inboxPageUrl: INBOX_URL,
    });
    const portal: UserPrincipal = {
      kind: 'user',
      userId: ANA.id,
      roles: [],
      institutionId: undefined,
      portal: { systemId: systems.fin, systemName: 'portal' },
    };
    const seen = await inbox.open(portal, item.id);
    // The bell sends the person to Avisa to read it: the link is the inbox page.
    expect(seen).toMatchObject({
      confidential: true,
      body: null,
      link: INBOX_URL,
      openedAt: null,
    });
    expect(seen.title).toBe('Mensagem confidencial de Finanças Digitais');
    expect((await inboxItemOf(id)).opened_at).toBeNull();
  });

  it('answers a repeat with the original, and refuses the same key in clear (409)', async () => {
    const body = confidentialBody(systems.fin, {
      channels: ['inapp'],
      recipient: { userId: ANA.id },
    });
    const first = await as(cookies.admin, 'post', '/admin/notifications', body);
    const repeat = await as(cookies.admin, 'post', '/admin/notifications', body);
    expect(repeat.status).toBe(202);
    expect(repeat.get('Idempotent-Replayed')).toBe('true');
    expect(idOf(repeat)).toBe(idOf(first));
    const inClear = await as(cookies.admin, 'post', '/admin/notifications', {
      ...body,
      confidential: undefined,
      template: undefined,
      variables: undefined,
      text: { inapp: SECRET.freeText },
    });
    expect(inClear.status).toBe(409);
  });
});

describe('who may receive a confidential message', () => {
  it('lets a manager send to a person of their institution, not another one (404)', async () => {
    const own = await as(
      cookies.finManager,
      'post',
      '/admin/notifications',
      confidentialBody(systems.fin, { channels: ['inapp'], recipient: { userId: ANA.id } }),
    );
    expect(own.status).toBe(202);
    const other = await as(
      cookies.sauManager,
      'post',
      '/admin/notifications',
      confidentialBody(systems.sau, { channels: ['inapp'], recipient: { userId: ANA.id } }),
    );
    expect(other.status).toBe(404);
  });

  it('refuses a person unknown or disabled in Autentica (404)', async () => {
    for (const userId of ['user-nobody', 'user-old']) {
      const res = await as(
        cookies.admin,
        'post',
        '/admin/notifications',
        confidentialBody(systems.fin, { channels: ['inapp'], recipient: { userId } }),
      );
      expect(res.status).toBe(404);
    }
  });

  it('refuses the e-mail notice to a person with no address in Autentica (400)', async () => {
    const res = await as(
      cookies.admin,
      'post',
      '/admin/notifications',
      confidentialBody(systems.fin, {
        channels: ['inapp', 'email'],
        recipient: { userId: NOEMAIL.id },
      }),
    );
    expect(res.status).toBe(400);
  });

  it('refuses a group, a typed address, and text for SMS or e-mail (400), storing nothing', async () => {
    const before = await one<{ n: number }>('SELECT count(*)::int AS n FROM notifications');
    for (const overrides of [
      { channels: ['inapp'], recipient: { group: { role: 'gestor' } } },
      { channels: ['inapp', 'email'], recipient: { userId: ANA.id, email: 'outra@example.org' } },
      {
        channels: ['inapp', 'email'],
        recipient: { userId: ANA.id },
        template: undefined,
        variables: undefined,
        text: { inapp: SECRET.freeText, emailSubject: 'x', emailText: SECRET.freeText },
      },
    ]) {
      const res = await as(
        cookies.admin,
        'post',
        '/admin/notifications',
        confidentialBody(systems.fin, overrides),
      );
      expect(res.status).toBe(400);
    }
    const after = await one<{ n: number }>('SELECT count(*)::int AS n FROM notifications');
    expect(after.n).toBe(before.n);
  });
});

describe('the preview of a confidential message', () => {
  it('shows the fixed notice for SMS and e-mail, whatever text came, and the inbox text', async () => {
    const res = await as(cookies.admin, 'post', '/admin/notifications/preview', {
      systemId: systems.fin,
      confidential: true,
      text: { sms: SECRET.freeText, inapp: SECRET.freeText, inappTitle: SECRET.freeTitle },
    });
    expect(res.status).toBe(200);
    const preview = res.body as {
      sms?: { text: string };
      email?: { subject: string; html: string };
      inapp?: { title: string | null; body: string };
    };
    expect(preview.sms?.text).toBe(
      `Tem uma nova mensagem de Financas Digitais. Entre no Avisa para a ler: ${INBOX_URL}`,
    );
    expect(preview.email?.subject).toBe('Nova mensagem de Finanças Digitais');
    expect(preview.email?.html).toContain(INBOX_URL);
    expect(JSON.stringify(preview.email)).not.toContain(SECRET.freeText);
    expect(preview.inapp).toMatchObject({ title: SECRET.freeTitle, body: SECRET.freeText });
  });
});

describe('free text, rotation and the purge', () => {
  let notificationId = '';
  let itemId = '';
  const ana: UserPrincipal = { kind: 'user', userId: ANA.id, roles: [], institutionId: undefined };

  beforeAll(async () => {
    const res = await as(
      cookies.admin,
      'post',
      '/admin/notifications',
      confidentialBody(systems.fin, {
        channels: ['inapp'],
        recipient: { userId: ANA.id },
        template: undefined,
        variables: undefined,
        text: { inapp: SECRET.freeText, inappTitle: SECRET.freeTitle },
      }),
    );
    expect(res.status).toBe(202);
    notificationId = idOf(res);
    await deliver(notificationId);
    itemId = (await inboxItemOf(notificationId)).id;
    expectNoSecretIn(await everythingStored());
  });

  it('still opens with the old key kept as previous after a rotation, and not without it', async () => {
    const rotated = meInboxService(pgMeInboxRepository(pool), {
      contentKeyring: parseContentKeyring(keyB, [keyA]),
    });
    expect(await rotated.open(ana, itemId)).toMatchObject({
      title: SECRET.freeTitle,
      body: SECRET.freeText,
    });

    const oldKeyGone = meInboxService(pgMeInboxRepository(pool), {
      contentKeyring: parseContentKeyring(keyB),
      logger: logs.logger,
    });
    await expect(oldKeyGone.open(ana, itemId)).rejects.toMatchObject({ status: 503 });
  });

  it('empties the content after its retention, read or not; the item stays as expired', async () => {
    // As if 30 days had passed. avisa_app cannot change purge_after: the superuser does.
    await superuser.query(
      `UPDATE notification_contents SET purge_after = now() - interval '1 second'
        WHERE notification_id = $1`,
      [notificationId],
    );
    const purge = retentionPurge({
      pool,
      key: parseRecipientHashKey(randomBytes(32).toString('base64')),
      logger: logs.logger,
      batchSize: 100,
    });
    await purge.run();

    const content = await one<{ sealed: Buffer | null; key_id: string | null; purged: boolean }>(
      `SELECT sealed, key_id, purged_at IS NOT NULL AS purged FROM notification_contents
        WHERE notification_id = $1`,
      [notificationId],
    );
    expect(content).toEqual({ sealed: null, key_id: null, purged: true });
    const item = await inboxItemOf(notificationId);
    expect(item).toMatchObject({ title: null, body: null, sealed: null, key_id: null });

    const listed = await as(cookies.ana, 'get', '/me/notifications');
    const view = (listed.body as { items: { id: string }[] }).items.find((i) => i.id === itemId);
    expect(view).toMatchObject({
      title: 'Mensagem expirada',
      body: null,
      link: null,
      confidential: true,
      expired: true,
    });
    const opened = await as(cookies.ana, 'get', `/me/notifications/${itemId}`);
    expect(opened.status).toBe(200);
    expect(opened.body).toMatchObject({ title: 'Mensagem expirada', body: null, expired: true });
  });

  it('fails a delivery the worker cannot open, rather than sending anything', async () => {
    const res = await as(
      cookies.admin,
      'post',
      '/admin/notifications',
      confidentialBody(systems.fin, { channels: ['inapp'], recipient: { userId: ANA.id } }),
    );
    const id = idOf(res);
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM deliveries WHERE notification_id = $1`,
      [id],
    );
    const withoutKey = deliveryProcessor({
      pool,
      repository: pgDeliveryRepository(),
      stateMachine: deliveryStateMachine({
        pool,
        events: deliveryEventBus(logs.logger),
        metrics: deliveryMetrics(),
        logger: logs.logger,
      }),
      handlers: fakeChannelHandlers(),
      metrics: deliveryMetrics(),
      logger: logs.logger,
      maxAttempts: { sms: 1, email: 1, inapp: 1 },
      contentKeyring: parseContentKeyring(keyB),
    });
    const outcome = await withoutKey.process({
      id: randomUUID(),
      data: { deliveryId: rows[0]?.id ?? '', notificationId: id, channel: 'inapp' },
      retryCount: 0,
      retryLimit: 0,
      signal: new AbortController().signal,
    });
    expect(outcome).toBe('failed');
    const delivery = await one<{ status: string; last_error: string }>(
      'SELECT status, last_error FROM deliveries WHERE id = $1',
      [rows[0]?.id],
    );
    expect(delivery.status).toBe('failed');
    expect(delivery.last_error).toContain('CONTENT_KEY_UNAVAILABLE');
    const items = await pool.query('SELECT 1 FROM inbox_items WHERE notification_id = $1', [id]);
    expect(items.rowCount).toBe(0);
  });
});
