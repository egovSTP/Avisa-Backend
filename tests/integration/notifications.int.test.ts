/**
 * POST /notifications and GET /notifications/{id} end to end, against a real PostgreSQL
 * set up like production (migrations as avisa_migrator, the API and pg-boss as
 * avisa_app), with real API keys and a real pg-boss queue. Nothing is delivered: the
 * workers come in T1.4, so the jobs stay in the queue where the tests can see them.
 */
import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import pg from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { createAuthenticators } from '../../src/auth/authenticators.js';
import { createPool } from '../../src/db/pool.js';
import { createFeatures } from '../../src/features.js';
import type { Problem } from '../../src/http/problem.js';
import { pgApiKeyRepository } from '../../src/modules/api-keys/repository.js';
import { apiKeyService } from '../../src/modules/api-keys/service.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import type {
  NotificationAccepted,
  NotificationView,
} from '../../src/modules/notifications/schemas.js';
import {
  notificationService,
  type NotificationServiceDeps,
} from '../../src/modules/notifications/service.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import { seedSmsSenders } from '../../src/modules/senders/seed.js';
import { seedExampleTemplates } from '../../src/modules/templates/examples.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import { deliveryStateMachine } from '../../src/modules/deliveries/state-machine.js';
import { pgSuppressionLookup } from '../../src/modules/suppressions/repository.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { pgBossDeliveryQueue, type DeliveryQueue } from '../../src/queue/delivery-queue.js';
import {
  testApiKeyConfig,
  testAutenticaConfig,
  TEST_ROLES,
  unusedKeySet,
} from '../support/auth.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs, type CapturedLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const INSTITUTION = 'inst-financas';

let database: TestDatabase;
let pool: pg.Pool;
let queue: QueueRuntime;
let logs: CapturedLogs;
let app: Express;
let govpayKey: string;
let sigefKey: string;
let govpayId: string;

/** Seed ids. */
const ids = {
  avisa: '',
  impostos: '',
  outro: '',
  govpayMail: '',
  templateV1: '',
  templateV2: '',
};

async function one<T extends pg.QueryResultRow>(sql: string, values: unknown[] = []): Promise<T> {
  const row = (await pool.query<T>(sql, values)).rows[0];
  if (row === undefined) throw new Error(`no row from: ${sql}`);
  return row;
}

function serviceDeps(overrides: Partial<NotificationServiceDeps> = {}): NotificationServiceDeps {
  return {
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
    ...overrides,
  };
}

function buildApp(deps: NotificationServiceDeps = serviceDeps()): Express {
  return createApp({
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
      },
      apiKeys: pgApiKeyRepository(pool),
      logger: logs.logger,
    }),
    features: createFeatures({ notifications: notificationService(deps) }),
  });
}

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);

  logs = captureLogs();
  const appUrl = database.roles.appUrl;
  pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test', logger: logs.logger });
  // pg-boss as avisa_app, as in production: it must work with data privileges only.
  queue = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: 'avisa-test-queue',
    logger: logs.logger,
  });
  queue.start();
  await queue.started();

  await pool.query(
    `INSERT INTO institutions (id, name, status, synced_at) VALUES ($1, 'Finanças', 'active', now())`,
    [INSTITUTION],
  );
  const system = (name: string, display: string) =>
    one<{ id: string }>(
      `INSERT INTO systems (name, display_name, institution_id) VALUES ($1, $2, $3) RETURNING id`,
      [name, display, INSTITUTION],
    );
  govpayId = (await system('govpay', 'GovPay')).id;
  const sigefId = (await system('sigef', 'SIGEF')).id;

  const smsSender = (name: string) =>
    one<{ id: string }>('INSERT INTO sms_senders (name) VALUES ($1) RETURNING id', [name]);
  ids.avisa = (await smsSender('AVISA')).id;
  ids.impostos = (await smsSender('IMPOSTOS')).id;
  ids.outro = (await smsSender('OUTRO')).id;
  // GovPay: AVISA (its default) and IMPOSTOS. SIGEF: OUTRO, and no default.
  for (const sender of [ids.avisa, ids.impostos]) {
    await pool.query('INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)', [
      govpayId,
      sender,
    ]);
  }
  await pool.query('INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)', [
    sigefId,
    ids.outro,
  ]);
  await pool.query('UPDATE systems SET default_sms_sender_id = $1 WHERE id = $2', [
    ids.avisa,
    govpayId,
  ]);
  ids.govpayMail = (
    await one<{ id: string }>(
      `INSERT INTO email_senders (address, credential_ref) VALUES ('govpay@avisa.gov.st', 'SMTP_GOVPAY')
       RETURNING id`,
    )
  ).id;
  await pool.query('UPDATE systems SET email_sender_override_id = $1 WHERE id = $2', [
    ids.govpayMail,
    govpayId,
  ]);

  const template = async (systemId: string, key: string) =>
    (
      await one<{ id: string }>(
        'INSERT INTO templates (system_id, key) VALUES ($1, $2) RETURNING id',
        [systemId, key],
      )
    ).id;
  const govpayReceipt = await template(govpayId, 'recibo');
  await template(sigefId, 'aviso-sigef');
  const version = async (n: number, smsText: string) =>
    (
      await one<{ id: string }>(
        `INSERT INTO template_versions (template_id, system_id, version, variables, sms_text,
                                        email_subject, email_text, inapp_body, inapp_link)
         VALUES ($1, $2, $3, '[{"name": "valor", "type": "money"}, {"name": "ref"}]', $4,
                 'Recibo {{ref}}', 'Pagámos {{valor}}.',
                 -- In-app content from version 2 on.
                 CASE WHEN $3::int >= 2 THEN 'Pagámos {{valor}}.' END,
                 CASE WHEN $3::int >= 2 THEN 'https://govpay.gov.st/recibos/{{ref}}' END) RETURNING id`,
        [govpayReceipt, govpayId, n, smsText],
      )
    ).id;
  ids.templateV1 = await version(1, 'v1: {{valor}}');
  ids.templateV2 = await version(2, 'Recebemos {{valor}}. Ref {{ref}}');

  const keys = apiKeyService(pgApiKeyRepository(pool));
  govpayKey = (await keys.issue({ systemName: 'govpay', label: 'testes' })).key;
  sigefKey = (await keys.issue({ systemName: 'sigef', label: 'testes' })).key;

  app = buildApp();
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await queue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

// --- helpers --------------------------------------------------------------------------

const smsAndEmail = {
  channels: ['sms', 'email'],
  recipient: { phone: '991 2345', email: 'Joana.Silva@Example.org' },
  text: {
    sms: 'O seu pagamento foi recebido.',
    emailSubject: 'Pagamento recebido',
    emailText: 'O seu pagamento foi recebido.',
  },
  reference: 'GP-2026-0042',
  callbackUrl: 'https://govpay.gov.st/avisa/estado',
};

function post(body: unknown, key: string = randomUUID(), apiKey = govpayKey, target = app) {
  return request(target)
    .post('/notifications')
    .set('X-API-Key', apiKey)
    .set('Idempotency-Key', key)
    .send(body as object);
}

async function smsSenderOf(notificationId: string): Promise<string | null> {
  const row = await one<{ sms_sender_id: string | null }>(
    `SELECT sms_sender_id FROM deliveries WHERE notification_id = $1 AND channel = 'sms'`,
    [notificationId],
  );
  return row.sms_sender_id;
}

async function emailSenderOf(notificationId: string): Promise<string | null> {
  const row = await one<{ email_sender_id: string | null }>(
    `SELECT email_sender_id FROM deliveries WHERE notification_id = $1 AND channel = 'email'`,
    [notificationId],
  );
  return row.email_sender_id;
}

async function countRows(table: string, where = 'TRUE', values: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM ${table} WHERE ${where}`,
    values,
  );
  return Number(rows[0]?.n);
}

interface JobRow {
  id: string;
  name: string;
  data: Record<string, unknown>;
}

async function jobsOf(notificationId: string): Promise<JobRow[]> {
  const { rows } = await pool.query<JobRow>(
    `SELECT id, name, data FROM pgboss.job WHERE data->>'notificationId' = $1 ORDER BY name`,
    [notificationId],
  );
  return rows;
}

function problemOf(res: request.Response): Problem {
  return res.body as Problem;
}

function pointersOf(res: request.Response): string[] {
  return (problemOf(res).errors ?? []).map((error) => error.pointer);
}

// --- tests ----------------------------------------------------------------------------

describe('POST /notifications', () => {
  it('stores and enqueues the notification in one go, and answers 202', async () => {
    const res = await post(smsAndEmail);

    expect(res.status).toBe(202);
    const body = res.body as NotificationAccepted;
    expect(body).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
      reference: 'GP-2026-0042',
      deliveries: [
        { channel: 'sms', status: 'queued' },
        { channel: 'email', status: 'queued' },
      ],
    });
    expect(res.headers.location).toBe(`notifications/${body.id}`);
    expect(res.headers['idempotent-replayed']).toBeUndefined();

    const notification = await one<Record<string, unknown>>(
      'SELECT * FROM notifications WHERE id = $1',
      [body.id],
    );
    expect(notification).toMatchObject({
      system_id: govpayId,
      recipient_phone: '+2399912345',
      recipient_email: 'joana.silva@example.org',
      recipient_user_id: null,
      template_version_id: null,
      reference: 'GP-2026-0042',
      callback_url: 'https://govpay.gov.st/avisa/estado',
      request_hash: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    });

    const content = await one<Record<string, unknown>>(
      `SELECT sms_text, email_subject, email_text, email_html, variables,
              purge_after > now() + interval '89 days' AS purge_in_90_days
         FROM notification_contents WHERE notification_id = $1`,
      [body.id],
    );
    expect(content).toEqual({
      sms_text: 'O seu pagamento foi recebido.',
      email_subject: 'Pagamento recebido',
      email_text: 'O seu pagamento foi recebido.',
      email_html: null,
      variables: null,
      purge_in_90_days: true,
    });

    const { rows: deliveries } = await pool.query<Record<string, unknown>>(
      `SELECT d.id, d.channel, d.status, d.sms_sender_id, d.email_sender_id,
              e.from_status, e.to_status
         FROM deliveries d JOIN delivery_events e ON e.delivery_id = d.id
        WHERE d.notification_id = $1 ORDER BY d.channel`,
      [body.id],
    );
    expect(deliveries).toMatchObject([
      { channel: 'sms', status: 'queued', sms_sender_id: ids.avisa, to_status: 'queued' },
      { channel: 'email', status: 'queued', email_sender_id: ids.govpayMail, to_status: 'queued' },
    ]);
    expect(deliveries.map((d) => d.from_status)).toEqual([null, null]);

    // One job per delivery, its id the delivery's, ids only in the payload.
    const jobs = await jobsOf(body.id);
    expect(jobs).toEqual([
      {
        id: deliveries[1]?.id,
        name: 'deliver-email',
        data: { deliveryId: deliveries[1]?.id, notificationId: body.id, channel: 'email' },
      },
      {
        id: deliveries[0]?.id,
        name: 'deliver-sms',
        data: { deliveryId: deliveries[0]?.id, notificationId: body.id, channel: 'sms' },
      },
    ]);

    // Personal data never reaches the logs.
    expect(logs.text()).toContain(body.id);
    expect(logs.text()).not.toMatch(/9912345|joana|pagamento foi recebido/i);
  });

  it('renders a template of the system, the latest version by default', async () => {
    const res = await post({
      channels: ['sms'],
      recipient: { phone: '+239 981 0000' },
      template: { key: 'recibo' },
      variables: { valor: 1500, ref: 'GP-7' },
    });

    expect(res.status).toBe(202);
    const { id } = res.body as NotificationAccepted;
    const stored = await one<Record<string, unknown>>(
      `SELECT n.template_version_id, c.sms_text, c.variables, c.email_subject
         FROM notifications n JOIN notification_contents c ON c.notification_id = n.id
        WHERE n.id = $1`,
      [id],
    );
    expect(stored).toEqual({
      template_version_id: ids.templateV2,
      sms_text: 'Recebemos 1 500,00 STN. Ref GP-7',
      variables: { valor: 1500, ref: 'GP-7' },
      email_subject: null, // only the requested channels are rendered
    });

    const view = await request(app).get(`/notifications/${id}`).set('X-API-Key', govpayKey);
    expect((view.body as NotificationView).template).toEqual({ key: 'recibo', version: 2 });
    expect((view.body as NotificationView).deliveries[0]?.smsParts).toBe(1);
  });

  it('renders the in-app title, body and link of a template', async () => {
    const res = await post({
      channels: ['inapp'],
      recipient: { userId: 'joana' },
      template: { key: 'recibo' },
      variables: { valor: '99.5', ref: 'GP 8/9' },
    });

    expect(res.status).toBe(202);
    const stored = await one<Record<string, unknown>>(
      'SELECT inapp_title, inapp_body, inapp_link FROM notification_contents WHERE notification_id = $1',
      [(res.body as NotificationAccepted).id],
    );
    expect(stored).toEqual({
      inapp_title: null,
      inapp_body: 'Pagámos 99,50 STN.',
      inapp_link: 'https://govpay.gov.st/recibos/GP%208%2F9',
    });
  });

  it('refuses missing and invalid variables in one 400, and stores nothing', async () => {
    const before = await one<{ n: string }>('SELECT count(*) AS n FROM notifications');
    const res = await post({
      channels: ['sms'],
      recipient: { phone: '9912345' },
      template: { key: 'recibo' },
      variables: { valor: 'mil dobras', extra: 'x' },
    });

    expect(res.status).toBe(400);
    expect(pointersOf(res)).toEqual(['/variables/extra', '/variables/ref', '/variables/valor']);
    expect(await one<{ n: string }>('SELECT count(*) AS n FROM notifications')).toEqual(before);
  });

  it('sends ready SMS text in GSM-7 too, and records its parts', async () => {
    const text = `Informação: a sua declaração está disponível — «Impostos». ${'x'.repeat(120)}`;
    const res = await post({
      channels: ['sms'],
      recipient: { phone: '9912345' },
      text: { sms: text },
    });

    expect(res.status).toBe(202);
    const { id } = res.body as NotificationAccepted;
    const stored = await one<{ sms_text: string; sms_parts: number }>(
      `SELECT c.sms_text, d.sms_parts FROM notification_contents c
         JOIN deliveries d ON d.notification_id = c.notification_id WHERE c.notification_id = $1`,
      [id],
    );
    expect(stored.sms_text).toMatch(
      /^Informacao: a sua declaracao esta disponivel - "Impostos". x+$/,
    );
    expect(stored.sms_parts).toBe(2);
  });

  it('seeds the example templates once, and sends with them', async () => {
    expect(await seedExampleTemplates(pool, govpayId)).toEqual({
      'ordem-pagamento': 'created',
      'recibo-pagamento': 'created',
    });
    expect(await seedExampleTemplates(pool, govpayId)).toEqual({
      'ordem-pagamento': 'exists',
      'recibo-pagamento': 'exists',
    });

    const res = await post({
      channels: ['sms'],
      recipient: { phone: '9912345' },
      template: { key: 'ordem-pagamento' },
      variables: { referencia: 'OP-1', valor: 2500, prazo: '2026-12-31' },
    });
    expect(res.status).toBe(202);
    const stored = await one<{ sms_text: string }>(
      'SELECT sms_text FROM notification_contents WHERE notification_id = $1',
      [(res.body as NotificationAccepted).id],
    );
    expect(stored.sms_text).toBe(
      'Ordem de pagamento OP-1: 2 500,00 STN a pagar ate 31/12/2026. ' +
        'Pague num balcao das Financas ou no GovPay.',
    );
  });

  describe('queue priority', () => {
    async function priorities(res: request.Response): Promise<Record<string, number>> {
      expect(res.status).toBe(202);
      const { rows } = await pool.query<{ name: string; priority: number }>(
        `SELECT name, priority FROM pgboss.job WHERE data->>'notificationId' = $1`,
        [(res.body as NotificationAccepted).id],
      );
      return Object.fromEntries(rows.map((row) => [row.name, row.priority]));
    }

    const fromTemplate = {
      channels: ['sms', 'email'],
      recipient: { phone: '9912345', email: 'joana@example.org' },
      template: { key: 'recibo', version: 2 },
      variables: { valor: 1500, ref: 'R-1' },
    };

    async function flag(value: boolean): Promise<void> {
      await pool.query(
        `UPDATE templates SET high_priority = $1 WHERE system_id = $2 AND key = $3`,
        [value, govpayId, 'recibo'],
      );
    }

    afterEach(() => flag(false));

    it('puts the e-mail job of a high-priority template at priority 10, and only that job', async () => {
      await flag(true);
      const jobs = await priorities(await post(fromTemplate));
      expect(jobs).toEqual({ 'deliver-email': 10, 'deliver-sms': 0 });
    });

    it('keeps both jobs at priority 0 for an ordinary template', async () => {
      const jobs = await priorities(await post(fromTemplate));
      expect(jobs).toEqual({ 'deliver-email': 0, 'deliver-sms': 0 });
    });

    it('keeps a free-text notification at priority 0', async () => {
      await flag(true);
      const jobs = await priorities(await post(smsAndEmail));
      expect(jobs).toEqual({ 'deliver-email': 0, 'deliver-sms': 0 });
    });
  });

  it('returns the original notification on a repeat, and enqueues nothing new', async () => {
    const key = `retry-${randomUUID()}`;
    const first = await post(smsAndEmail, key);
    const notifications = await countRows('notifications');
    const jobs = await countRows('pgboss.job');

    // Same request, written differently: the phone in E.164, fields in another order.
    const again = await post(
      { ...smsAndEmail, recipient: { email: 'joana.silva@example.org', phone: '+2399912345' } },
      key,
    );

    expect(again.status).toBe(202);
    expect(again.body).toEqual(first.body);
    expect(again.headers.location).toBe(first.headers.location);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(await countRows('notifications')).toBe(notifications);
    expect(await countRows('pgboss.job')).toBe(jobs);
  });

  it('accepts the same key from another system as another notification', async () => {
    const key = `shared-${randomUUID()}`;
    const govpay = await post(smsAndEmail, key);
    const sigef = await post(
      {
        channels: ['sms'],
        recipient: { phone: '9912345' },
        text: { sms: 'Olá' },
        senders: { sms: 'OUTRO' }, // SIGEF has no default sender
      },
      key,
      sigefKey,
    );

    expect(govpay.status).toBe(202);
    expect(sigef.status).toBe(202);
    expect((sigef.body as NotificationAccepted).id).not.toBe(
      (govpay.body as NotificationAccepted).id,
    );
  });

  it('answers concurrent repeats with one notification', async () => {
    const key = `race-${randomUUID()}`;
    const answers = await Promise.all(Array.from({ length: 5 }, () => post(smsAndEmail, key)));

    expect(answers.map((res) => res.status)).toEqual([202, 202, 202, 202, 202]);
    const notificationIds = new Set(answers.map((res) => (res.body as NotificationAccepted).id));
    expect(notificationIds.size).toBe(1);
    const [id] = [...notificationIds];
    expect(
      await countRows('notifications', 'system_id = $1 AND idempotency_key = $2', [govpayId, key]),
    ).toBe(1);
    expect(await jobsOf(id ?? '')).toHaveLength(2);
  });

  it('refuses a reused key with another request: 409, nothing changes', async () => {
    const key = `reuse-${randomUUID()}`;
    const first = await post(smsAndEmail, key);
    const jobs = await countRows('pgboss.job');

    const res = await post(
      { ...smsAndEmail, text: { ...smsAndEmail.text, sms: 'Outro texto' } },
      key,
    );

    expect(res.status).toBe(409);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(problemOf(res)).toMatchObject({ type: 'urn:avisa:problem:conflict', status: 409 });
    expect(await countRows('pgboss.job')).toBe(jobs);
    const content = await one<{ sms_text: string }>(
      'SELECT sms_text FROM notification_contents WHERE notification_id = $1',
      [(first.body as NotificationAccepted).id],
    );
    expect(content.sms_text).toBe('O seu pagamento foi recebido.');
  });

  it('refuses a channel without its recipient, and stores nothing', async () => {
    const key = `no-recipient-${randomUUID()}`;
    const res = await post({ ...smsAndEmail, recipient: { phone: '9912345' } }, key);

    expect(res.status).toBe(400);
    expect(problemOf(res)).toMatchObject({ type: 'urn:avisa:problem:validation-error' });
    expect(pointersOf(res)).toEqual(['/recipient/email']);
    expect(await countRows('notifications', 'idempotency_key = $1', [key])).toBe(0);
  });

  it('refuses an SMS sender that is not assigned to the system', async () => {
    const key = `sender-${randomUUID()}`;
    // OUTRO exists, but belongs to SIGEF.
    const res = await post({ ...smsAndEmail, senders: { sms: 'OUTRO' } }, key);

    expect(res.status).toBe(400);
    expect(pointersOf(res)).toEqual(['/senders/sms']);
    expect(problemOf(res).errors?.[0]?.detail).toContain('não está atribuído a este sistema');
    expect(await countRows('notifications', 'idempotency_key = $1', [key])).toBe(0);
  });

  it("uses the system's default SMS sender when none is given", async () => {
    const res = await post(smsAndEmail);

    expect(res.status).toBe(202);
    expect(await smsSenderOf((res.body as NotificationAccepted).id)).toBe(ids.avisa);
  });

  it('uses an SMS sender that is assigned, and refuses an e-mail sender that is not', async () => {
    const ok = await post({ ...smsAndEmail, senders: { sms: 'IMPOSTOS' } });
    expect(ok.status).toBe(202);
    expect(await smsSenderOf((ok.body as NotificationAccepted).id)).toBe(ids.impostos);

    const res = await post({ ...smsAndEmail, senders: { email: 'outro@avisa.gov.st' } });
    expect(res.status).toBe(400);
    expect(pointersOf(res)).toEqual(['/senders/email']);
  });

  it("uses Avisa's default e-mail sender when the system and its institution have none", async () => {
    const emailOnly = {
      channels: ['email'],
      recipient: { email: 'joana@example.org' },
      text: { emailSubject: 'Aviso', emailText: 'Olá.' },
    };
    const noreply = await one<{ id: string }>(
      `SELECT id FROM email_senders WHERE address = 'noreply@avisa.gov.st'`,
    );
    // Set up by the migration.
    expect(await one(`SELECT default_email_sender_id AS id FROM settings`)).toEqual(noreply);

    const res = await post(emailOnly, randomUUID(), sigefKey);
    expect(res.status).toBe(202);
    expect(await emailSenderOf((res.body as NotificationAccepted).id)).toBe(noreply.id);

    // Any system may also name it.
    const named = await post({ ...smsAndEmail, senders: { email: 'noreply@avisa.gov.st' } });
    expect(named.status).toBe(202);
    expect(await emailSenderOf((named.body as NotificationAccepted).id)).toBe(noreply.id);
  });

  it('follows a change of the default e-mail sender (what the admin dashboard will do)', async () => {
    const other = await one<{ id: string }>(
      `INSERT INTO email_senders (address, credential_ref) VALUES ('avisos@avisa.gov.st', 'SMTP_AVISOS')
       RETURNING id`,
    );
    const before = await one<{ id: string }>(`SELECT default_email_sender_id AS id FROM settings`);
    await pool.query('UPDATE settings SET default_email_sender_id = $1', [other.id]);
    try {
      const res = await post(
        {
          channels: ['email'],
          recipient: { email: 'joana@example.org' },
          text: { emailSubject: 'Aviso', emailText: 'Olá.' },
        },
        randomUUID(),
        sigefKey,
      );
      expect(res.status).toBe(202);
      expect(await emailSenderOf((res.body as NotificationAccepted).id)).toBe(other.id);
    } finally {
      await pool.query('UPDATE settings SET default_email_sender_id = $1', [before.id]);
    }
  });

  it('refuses an SMS without a sender when the system has no default', async () => {
    const key = `no-default-${randomUUID()}`;
    const res = await post(
      { channels: ['sms'], recipient: { phone: '9912345' }, text: { sms: 'Olá' } },
      key,
      sigefKey,
    );

    expect(res.status).toBe(400);
    expect(pointersOf(res)).toEqual(['/senders/sms']);
    expect(problemOf(res).errors?.[0]?.detail).toContain('não tem um remetente SMS predefinido');
    expect(await countRows('notifications', 'idempotency_key = $1', [key])).toBe(0);
  });

  it('accepts an SMS of up to 3 parts (459 characters once in GSM-7)', async () => {
    // 459 ç: 7 parts in UCS-2, 3 in GSM-7 once they become c.
    const res = await post({
      channels: ['sms'],
      recipient: { phone: '9912345' },
      text: { sms: 'ç'.repeat(459) },
    });

    expect(res.status).toBe(202);
    const { id } = res.body as NotificationAccepted;
    const row = await one<{ sms_parts: number }>(
      'SELECT sms_parts FROM deliveries WHERE notification_id = $1',
      [id],
    );
    expect(row.sms_parts).toBe(3);
  });

  it('refuses ready SMS text over the part limit with a 400, and stores nothing', async () => {
    const key = `too-long-${randomUUID()}`;
    const res = await post(
      { channels: ['sms'], recipient: { phone: '9912345' }, text: { sms: 'a'.repeat(460) } },
      key,
    );

    expect(res.status).toBe(400);
    expect(problemOf(res)).toMatchObject({ type: 'urn:avisa:problem:validation-error' });
    expect(pointersOf(res)).toEqual(['/text/sms']);
    const detail = problemOf(res).errors?.[0]?.detail;
    expect(detail).toContain('460 caracteres');
    expect(detail).toContain('ocuparia 4 SMS');
    expect(detail).toContain('o máximo é 3 SMS concatenadas (459 caracteres');
    expect(await countRows('notifications', 'idempotency_key = $1', [key])).toBe(0);
  });

  it('refuses a template whose SMS text, once filled in, is over the part limit', async () => {
    const key = `too-long-template-${randomUUID()}`;
    const res = await post(
      {
        channels: ['sms'],
        recipient: { phone: '9912345' },
        template: { key: 'recibo' },
        variables: { valor: 1500, ref: 'R'.repeat(450) },
      },
      key,
    );

    expect(res.status).toBe(400);
    expect(pointersOf(res)).toEqual(['/template']);
    expect(problemOf(res).errors?.[0]?.detail).toContain('O texto SMS do modelo «recibo»');
    expect(await countRows('notifications', 'idempotency_key = $1', [key])).toBe(0);
  });

  it('takes the part limit from the configuration', async () => {
    const oneSms = buildApp(serviceDeps({ smsMaxParts: 1 }));
    const body = (sms: string) => ({
      channels: ['sms'],
      recipient: { phone: '9912345' },
      text: { sms },
    });

    expect((await post(body('a'.repeat(160)), randomUUID(), govpayKey, oneSms)).status).toBe(202);
    const res = await post(body('a'.repeat(161)), randomUUID(), govpayKey, oneSms);
    expect(res.status).toBe(400);
    expect(problemOf(res).errors?.[0]?.detail).toContain('o máximo é 1 SMS (160 caracteres');
  });

  it('seeds the Unitel Sender IDs once, and assigns them to a system that can then send', async () => {
    const system = await one<{ id: string }>(
      `INSERT INTO systems (name, display_name, institution_id) VALUES ('seeded', 'Seeded', $1)
       RETURNING id`,
      [INSTITUTION],
    );

    expect(await seedSmsSenders(pool, ['GOV.ST', 'IMPOSTOS', 'AVISA'])).toEqual({
      senders: { 'GOV.ST': 'created', IMPOSTOS: 'exists', AVISA: 'exists' },
    });
    expect(await seedSmsSenders(pool, ['GOV.ST', 'IMPOSTOS'], system.id)).toEqual({
      senders: { 'GOV.ST': 'exists', IMPOSTOS: 'exists' },
      assigned: ['GOV.ST', 'IMPOSTOS'],
      defaultSender: 'GOV.ST',
    });
    // Again: nothing new, and an existing default is kept.
    expect(await seedSmsSenders(pool, ['IMPOSTOS', 'GOV.ST'], system.id)).toEqual({
      senders: { IMPOSTOS: 'exists', 'GOV.ST': 'exists' },
      assigned: [],
      defaultSender: 'GOV.ST',
    });
    expect(await pgSenderLookup(pool).findAssignedSmsSender(system.id, 'IMPOSTOS')).toMatchObject({
      name: 'IMPOSTOS',
      active: true,
    });
  });

  it("refuses another system's template as if it did not exist", async () => {
    const res = await post({
      channels: ['sms'],
      recipient: { phone: '9912345' },
      template: { key: 'aviso-sigef' },
    });

    expect(res.status).toBe(400);
    expect(pointersOf(res)).toEqual(['/template']);
  });

  it('refuses a template version, or channel, the template does not have', async () => {
    const version = await post({
      channels: ['sms'],
      recipient: { phone: '9912345' },
      template: { key: 'recibo', version: 9 },
      variables: { valor: '1' },
    });
    expect(pointersOf(version)).toEqual(['/template']);

    const channel = await post({
      channels: ['sms', 'inapp'],
      recipient: { phone: '9912345', userId: 'u-1' },
      template: { key: 'recibo', version: 1 },
      variables: { valor: '1', ref: '2' },
    });
    expect(channel.status).toBe(400);
    expect(pointersOf(channel)).toEqual(['/channels/1']);
  });

  it('refuses invalid input before touching anything', async () => {
    const noKey = await request(app)
      .post('/notifications')
      .set('X-API-Key', govpayKey)
      .send(smsAndEmail);
    expect(noKey.status).toBe(400);
    expect(problemOf(noKey).errors).toEqual([
      { location: 'header', pointer: '/Idempotency-Key', detail: expect.any(String) as unknown },
    ]);

    const fixedLine = await post({
      ...smsAndEmail,
      recipient: { ...smsAndEmail.recipient, phone: '222 1234' },
    });
    expect(pointersOf(fixedLine)).toEqual(['/recipient/phone']);

    const group = await post({ ...smsAndEmail, recipient: { group: 'todos' } });
    expect(pointersOf(group)).toContain('/recipient/group');
  });

  it('refuses a request without a valid API key', async () => {
    const res = await request(app)
      .post('/notifications')
      .set('Idempotency-Key', randomUUID())
      .send(smsAndEmail);

    expect(res.status).toBe(401);
  });

  it('stores and enqueues nothing when the transaction rolls back', async () => {
    const key = `rollback-${randomUUID()}`;
    const real = pgBossDeliveryQueue(queue);
    let jobsInsideTransaction = -1;
    // The jobs are written for real, then the transaction fails before COMMIT.
    const failingQueue: DeliveryQueue = {
      async enqueue(client, jobs) {
        await real.enqueue(client, jobs);
        const { rows } = await client.query<{ n: string }>(
          'SELECT count(*) AS n FROM pgboss.job WHERE id = ANY($1::uuid[])',
          [jobs.map((job) => job.deliveryId)],
        );
        jobsInsideTransaction = Number(rows[0]?.n);
        throw new Error('simulated failure after enqueueing');
      },
    };
    const notifications = await countRows('notifications');
    const deliveries = await countRows('deliveries');
    const events = await countRows('delivery_events');
    const jobs = await countRows('pgboss.job');

    const res = await post(
      smsAndEmail,
      key,
      govpayKey,
      buildApp(serviceDeps({ queue: failingQueue })),
    );

    expect(res.status).toBe(500);
    expect(jobsInsideTransaction).toBe(2);
    expect(await countRows('notifications')).toBe(notifications);
    expect(await countRows('notification_contents')).toBe(notifications);
    expect(await countRows('deliveries')).toBe(deliveries);
    expect(await countRows('delivery_events')).toBe(events);
    expect(await countRows('pgboss.job')).toBe(jobs);

    // The key was never used: the same request succeeds afterwards.
    const retry = await post(smsAndEmail, key);
    expect(retry.status).toBe(202);
    expect(retry.headers['idempotent-replayed']).toBeUndefined();
  });
});

describe('GET /notifications/{id}', () => {
  it('shows each channel of the caller’s own notification', async () => {
    const accepted = (await post(smsAndEmail)).body as NotificationAccepted;

    const res = await request(app).get(`/notifications/${accepted.id}`).set('X-API-Key', govpayKey);

    expect(res.status).toBe(200);
    const view = res.body as NotificationView;
    expect(view).toMatchObject({
      id: accepted.id,
      reference: 'GP-2026-0042',
      template: null,
      deliveries: [
        {
          channel: 'sms',
          status: 'queued',
          attempts: 0,
          smsParts: 1, // known on acceptance; the provider's count replaces it when sent
          lastError: null,
          sentAt: null,
          deliveredAt: null,
          failedAt: null,
        },
        { channel: 'email', status: 'queued', attempts: 0 },
      ],
    });
    expect(Date.parse(view.createdAt)).not.toBeNaN();
    // No content and no recipient in the answer.
    expect(JSON.stringify(view)).not.toMatch(/9912345|joana|pagamento/i);
  });

  it("answers 404 for another system's notification", async () => {
    const accepted = (await post(smsAndEmail)).body as NotificationAccepted;

    const res = await request(app).get(`/notifications/${accepted.id}`).set('X-API-Key', sigefKey);

    expect(res.status).toBe(404);
    expect(problemOf(res)).toMatchObject({ type: 'urn:avisa:problem:not-found' });
  });

  it('answers 404 for an id that does not exist and 400 for one that is not a UUID', async () => {
    const missing = await request(app)
      .get(`/notifications/${randomUUID()}`)
      .set('X-API-Key', govpayKey);
    const invalid = await request(app).get('/notifications/123').set('X-API-Key', govpayKey);

    expect(missing.status).toBe(404);
    expect(invalid.status).toBe(400);
  });
});
