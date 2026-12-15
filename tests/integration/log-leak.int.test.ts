/**
 * No personal data and no secret in the logs (CLAUDE.md, rules 6 and 7; T4.3), checked on
 * a full flow with the real logger writing to memory:
 *
 * - a State system's request over HTTP with its API key (and a repeat of it, a request
 *   refused by validation, and a status query);
 * - the SMS through the real Unitel handler and the Unitel simulator, the e-mail through
 *   the real SMTP handler and Mailpit, by the real delivery workers on pg-boss;
 * - the status webhooks by the real webhook worker to a local receiver, the first call
 *   refused (so a retry is logged too);
 * - the retention purge of the notification.
 *
 * Then no phone number, e-mail address, message text, subject, API key, webhook secret or
 * provider credential may appear in any log line, in any form; and the pg-boss jobs hold
 * ids only, in their data and in what they keep of a failure.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import pg from 'pg';
import request from 'supertest';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { createApp } from '../../src/app.js';
import { createAuthenticators } from '../../src/auth/authenticators.js';
import { smtpEmailHandler } from '../../src/channels/email/smtp-handler.js';
import { smtpTransports, type SmtpTransports } from '../../src/channels/email/transports.js';
import { createUnitelClient, type UnitelClient } from '../../src/channels/sms/unitel-client.js';
import { unitelSmsHandler } from '../../src/channels/sms/unitel-handler.js';
import { credentialsFrom } from '../../src/config/smtp.js';
import { parseUnitelConfig } from '../../src/config/unitel.js';
import { createPool } from '../../src/db/pool.js';
import { createFeatures } from '../../src/features.js';
import { pgApiKeyRepository } from '../../src/modules/api-keys/repository.js';
import { apiKeyService } from '../../src/modules/api-keys/service.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import { deliveryProcessor } from '../../src/modules/deliveries/processor.js';
import { pgDeliveryRepository } from '../../src/modules/deliveries/repository.js';
import { deliveryStateMachine } from '../../src/modules/deliveries/state-machine.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import type { NotificationAccepted } from '../../src/modules/notifications/schemas.js';
import { notificationService } from '../../src/modules/notifications/service.js';
import { retentionPurge } from '../../src/modules/retention/purge.js';
import { parseRecipientHashKey } from '../../src/modules/retention/recipient-hash.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import { pgSuppressionLookup } from '../../src/modules/suppressions/repository.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import { webhookProcessor } from '../../src/modules/webhooks/processor.js';
import { webhookRecorder } from '../../src/modules/webhooks/recorder.js';
import { pgWebhookRepository } from '../../src/modules/webhooks/repository.js';
import { webhookSecretService } from '../../src/modules/webhooks/secret-service.js';
import { parseMasterKey } from '../../src/modules/webhooks/secrets.js';
import { httpWebhookSender } from '../../src/modules/webhooks/sender.js';
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { pgBossDeliveryQueue } from '../../src/queue/delivery-queue.js';
import { startDeliveryWorkers } from '../../src/queue/delivery-workers.js';
import { pgBossWebhookQueue } from '../../src/queue/webhook-queue.js';
import { startWebhookWorkers } from '../../src/queue/webhook-workers.js';
import { createSimApp } from '../../tools/unitel-sim/app.js';
import { DEFAULT_BEHAVIOUR } from '../../tools/unitel-sim/behaviour.js';
import { BASE_PATH } from '../../tools/unitel-sim/contract.js';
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
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const MAILPIT_IMAGE = 'axllent/mailpit:v1.34.1';

// --- the personal data and the secrets that must never be logged ----------------------

const PERSON = {
  phoneAsGiven: '991 2345',
  phoneDigits: '9912345',
  phoneE164: '+2399912345',
  email: 'Joana.Silva@Example.org',
  emailLocalPart: 'joana.silva',
};
const MESSAGE = {
  sms: 'Ola Joana, o codigo de levantamento e 482913.',
  emailSubject: 'Recibo confidencial GP-7781',
  emailText: 'Recebemos o seu pagamento de 1 875,00 STN referente ao NIF 123456789.',
  emailHtml: '<p>Recebemos o seu pagamento de <b>1 875,00 STN</b> (NIF 123456789).</p>',
};
/** A second person, only in a request refused by validation. */
const REFUSED = { phone: '+351 912 345 678', email: 'outra.pessoa@example.pt' };
const SECRETS = {
  unitelPassword: 'sim-shared-password-77',
  unitelToken: 'sim-token-gov-9f3a',
  smtpPassword: 'pw-smtp-default-5521',
  // A JWT-shaped token, built here so that no token literal sits in the code (secret scan).
  bearer: [{ alg: 'RS256' }, { sub: 'joana' }, 'not-a-signature']
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .join('.'),
};

const logs = captureLogs();
const { logger } = logs;
const masterKey = parseMasterKey(randomBytes(32).toString('base64'));
const hashKey = parseRecipientHashKey(randomBytes(32).toString('base64'));

let database: TestDatabase;
let superuser: pg.Client;
let apiPool: pg.Pool;
let workerPool: pg.Pool;
let apiQueue: QueueRuntime;
let workerQueue: QueueRuntime;
let app: Express;
let apiKey: string;
let webhookSecret: string;
let sim: http.Server;
let unitelClient: UnitelClient;
let mailpit: StartedTestContainer;
let mailpitApi: string;
let transports: SmtpTransports;
let receiver: http.Server;
let receiverUrl: string;
const received: { status: number; body: string }[] = [];
/** Status codes the receiver answers with, in turn; then 200. */
const answers = [500];

async function until(what: string, check: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

beforeAll(
  async () => {
    // The Unitel simulator.
    sim = createSimApp({ behaviour: DEFAULT_BEHAVIOUR, log: () => undefined }).listen(
      0,
      '127.0.0.1',
    );
    await new Promise((resolve) => sim.once('listening', resolve));
    const simUrl = `http://127.0.0.1:${String((sim.address() as AddressInfo).port)}`;
    const unitel = parseUnitelConfig({
      UNITEL_BASE_URL: `${simUrl}${BASE_PATH}`,
      UNITEL_USER_ID: 'avisa',
      UNITEL_USER_NAME: 'avisa-app',
      UNITEL_CANAL_CODE: 'SMSGW',
      UNITEL_ROLES_NAME: 'SMSGW',
      UNITEL_PASSWORD: SECRETS.unitelPassword,
      UNITEL_REMOTE_IP: '10.0.0.5',
      UNITEL_SENDERS: 'GOV.ST',
      UNITEL_SENDER_GOV_ST_CLIENT_ID: 'client-gov',
      UNITEL_SENDER_GOV_ST_TOKEN: SECRETS.unitelToken,
    });
    if (unitel === null) throw new Error('no Unitel config');
    unitelClient = createUnitelClient(unitel);

    // Mailpit, over STARTTLS with its own certificate.
    mailpit = await new GenericContainer(MAILPIT_IMAGE)
      .withEnvironment({
        MP_SMTP_AUTH_ACCEPT_ANY: 'true',
        MP_SMTP_TLS_CERT: 'sans:localhost',
        MP_SMTP_TLS_KEY: 'sans:localhost',
        MP_SMTP_REQUIRE_STARTTLS: 'true',
        MP_SMTP_AUTH_ALLOW_INSECURE: 'false',
      })
      .withExposedPorts(1025, 8025)
      .withWaitStrategy(Wait.forListeningPorts())
      .start();
    mailpitApi = `http://${mailpit.getHost()}:${String(mailpit.getMappedPort(8025))}`;
    const smtp = {
      host: mailpit.getHost(),
      port: mailpit.getMappedPort(1025),
      defaultFrom: 'noreply@avisa.gov.st',
      messageIdDomain: 'avisa.gov.st',
      returnPath: 'bounces@avisa.gov.st',
      tlsAllowUntrusted: true,
      maxConnections: 2,
      connectTimeoutMs: 5_000,
      timeoutMs: 10_000,
      credentials: (ref: string) =>
        credentialsFrom(
          { SMTP_USER: 'noreply@avisa.gov.st', SMTP_PASSWORD: SECRETS.smtpPassword },
          ref,
        ),
    };
    transports = smtpTransports(smtp);

    // The system's webhook receiver: the first call refused, then accepted.
    receiver = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const status = answers.shift() ?? 200;
        received.push({ status, body: Buffer.concat(chunks).toString('utf8') });
        res.writeHead(status, { 'Content-Type': 'text/plain' }).end(status === 200 ? 'ok' : 'no');
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    receiverUrl = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}/avisa/estado`;

    // PostgreSQL, set up like production.
    database = await startTestDatabase({ avisaRoles: true });
    if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
    const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
    if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
    const appUrl = database.roles.appUrl;
    superuser = new pg.Client({ connectionString: database.url });
    await superuser.connect();

    // The API process.
    apiPool = createPool({ databaseUrl: appUrl, applicationName: 'leak-api', logger });
    apiQueue = createQueueRuntime({ databaseUrl: appUrl, applicationName: 'leak-api-q', logger });
    apiQueue.start();
    await apiQueue.started();
    await apiPool.query(
      `INSERT INTO institutions (id, name, status, synced_at) VALUES ('inst-financas', 'Finanças', 'active', now())`,
    );
    const system = await apiPool.query<{ id: string }>(
      `INSERT INTO systems (name, display_name, institution_id) VALUES ('govpay', 'GovPay', 'inst-financas')
     RETURNING id`,
    );
    const sender = await apiPool.query<{ id: string }>(
      `INSERT INTO sms_senders (name) VALUES ('GOV.ST') RETURNING id`,
    );
    await apiPool.query(
      'INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)',
      [system.rows[0]?.id, sender.rows[0]?.id],
    );
    await apiPool.query('UPDATE systems SET default_sms_sender_id = $1 WHERE id = $2', [
      sender.rows[0]?.id,
      system.rows[0]?.id,
    ]);
    apiKey = (
      await apiKeyService(pgApiKeyRepository(apiPool)).issue({
        systemName: 'govpay',
        label: 'teste de fugas',
      })
    ).key;
    webhookSecret = (await webhookSecretService(apiPool, masterKey).issue('govpay')).secret;
    app = createApp({
      nodeEnv: 'test',
      logger,
      readiness: [],
      authenticators: createAuthenticators({
        keys: unusedKeySet(),
        config: {
          apiKey: testApiKeyConfig(),
          autentica: testAutenticaConfig(),
          autenticaJwksUrl: new URL('http://127.0.0.1:9/never-used'),
          roles: TEST_ROLES,
        },
        apiKeys: pgApiKeyRepository(apiPool),
        logger,
      }),
      features: createFeatures({
        notifications: notificationService({
          pool: apiPool,
          notifications: pgNotificationRepository(apiPool),
          senders: pgSenderLookup(apiPool),
          templates: pgTemplateLookup(apiPool),
          templateService: templateService(),
          suppressions: pgSuppressionLookup(apiPool),
          stateMachine: deliveryStateMachine({
            pool: apiPool,
            events: deliveryEventBus(logger),
            metrics: deliveryMetrics(),
            logger,
          }),
          queue: pgBossDeliveryQueue(apiQueue),
          logger,
          contentRetentionDays: 90,
        }),
      }),
    });

    // The worker process: delivery workers with the real handlers, and the webhook worker.
    workerPool = createPool({
      databaseUrl: appUrl,
      applicationName: 'leak-worker',
      logger,
      max: 10,
    });
    workerQueue = createQueueRuntime({
      databaseUrl: appUrl,
      applicationName: 'leak-worker-q',
      logger,
      boss: { supervise: true, superviseIntervalSeconds: 1, monitorIntervalSeconds: 1 },
    });
    workerQueue.start();
    const boss = await workerQueue.started();
    const metrics = deliveryMetrics();
    const webhookRepository = pgWebhookRepository();
    const webhookQueue = pgBossWebhookQueue(workerQueue);
    const stateMachine = deliveryStateMachine({
      pool: workerPool,
      events: deliveryEventBus(logger),
      metrics,
      logger,
      inTransaction: [webhookRecorder(webhookRepository, webhookQueue)],
    });
    const processor = deliveryProcessor({
      pool: workerPool,
      repository: pgDeliveryRepository(),
      stateMachine,
      handlers: {
        sms: unitelSmsHandler({ config: unitel, client: unitelClient, logger }),
        email: smtpEmailHandler({ config: smtp, transports, logger }),
      },
      metrics,
      logger,
      maxAttempts: { sms: 3, email: 3, inapp: 3 },
    });
    await startDeliveryWorkers(
      boss,
      processor,
      {
        channels: {
          sms: { concurrency: 2, maxAttempts: 3 },
          email: { concurrency: 2, maxAttempts: 3 },
        },
        retryDelaySeconds: 1,
        retryDelayMaxSeconds: 1,
        jobExpireSeconds: 60,
        pollingIntervalSeconds: 0.5,
      },
      logger,
    );
    await startWebhookWorkers(
      boss,
      webhookProcessor({
        pool: workerPool,
        repository: webhookRepository,
        queue: webhookQueue,
        sender: httpWebhookSender,
        masterKey,
        policy: { requireHttps: false, allowedHosts: ['127.0.0.1'] },
        logger,
        maxAttempts: 5,
        maxAgeHours: 24,
        timeoutSeconds: 5,
      }),
      {
        concurrency: 2,
        maxAttempts: 5,
        retryDelaySeconds: 1,
        retryDelayMaxSeconds: 1,
        timeoutSeconds: 5,
        pollingIntervalSeconds: 0.5,
      },
      logger,
    );
  },
  2 * DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS,
);

afterAll(async () => {
  await workerQueue.stop().catch(() => undefined);
  await apiQueue.stop().catch(() => undefined);
  await workerPool.end().catch(() => undefined);
  await apiPool.end().catch(() => undefined);
  await superuser.end().catch(() => undefined);
  transports.close();
  unitelClient.close();
  sim.closeAllConnections();
  await new Promise((resolve) => sim.close(resolve));
  await new Promise((resolve) => receiver.close(resolve));
  await mailpit.stop();
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

it('a full flow logs no personal data and no secret', async () => {
  const idempotencyKey = randomUUID();
  const body = {
    channels: ['sms', 'email'],
    recipient: { phone: PERSON.phoneAsGiven, email: PERSON.email },
    text: MESSAGE,
    reference: 'GP-2026-7781',
    callbackUrl: receiverUrl,
  };
  const post = () =>
    request(app)
      .post('/notifications')
      .set('X-API-Key', apiKey)
      .set('Idempotency-Key', idempotencyKey)
      // Not used by the API key path; must not be logged either.
      .set('Authorization', `Bearer ${SECRETS.bearer}`)
      .send(body);

  // The request, and its repeat (the same notification back).
  const accepted = await post().expect(202);
  const { id } = accepted.body as NotificationAccepted;
  expect((await post().expect(202)).body).toMatchObject({ id });
  // A request refused by validation: a foreign number, with another person's data.
  await request(app)
    .post('/notifications')
    .set('X-API-Key', apiKey)
    .set('Idempotency-Key', randomUUID())
    .send({
      channels: ['sms', 'email'],
      recipient: { phone: REFUSED.phone, email: REFUSED.email },
      text: { sms: MESSAGE.sms },
    })
    .expect(400);
  // A query string with a phone number in it (an unknown route).
  await request(app).get(`/notifications?to=${PERSON.phoneDigits}`).set('X-API-Key', apiKey);

  // Delivered by the workers: the SMS to the simulator, the e-mail to Mailpit, and both
  // status webhooks to the receiver (the first after a refusal).
  await until('both deliveries sent', async () => {
    const { rows } = await apiPool.query<{ status: string }>(
      'SELECT status FROM deliveries WHERE notification_id = $1',
      [id],
    );
    return rows.length === 2 && rows.every((row) => row.status === 'sent');
  });
  await until('both webhooks accepted', () =>
    Promise.resolve(received.filter((r) => r.status === 200).length >= 2),
  );
  const mail = (await (await fetch(`${mailpitApi}/api/v1/messages`)).json()) as {
    messages: { To: { Address: string }[] }[];
  };
  expect(mail.messages.map((m) => m.To[0]?.Address)).toEqual([PERSON.email.toLowerCase()]);
  await request(app).get(`/notifications/${id}`).set('X-API-Key', apiKey).expect(200);

  // The retention purge, once the notification is due.
  await superuser.query(
    `UPDATE notification_contents SET purge_after = now() - interval '1 day' WHERE notification_id = $1`,
    [id],
  );
  const purged = await retentionPurge({
    pool: workerPool,
    key: hashKey,
    logger,
    batchSize: 10,
  }).run();
  expect(purged.notifications).toBe(1);

  // The flow was logged...
  const messages = logs.lines().map((line) => line.message);
  expect(messages).toEqual(
    expect.arrayContaining([
      'request completed',
      'request rejected',
      'notification accepted',
      'webhook call will be retried',
      'webhook delivered',
      'retention purge finished',
    ]),
  );
  // ...and nothing personal or secret, in any case or spacing.
  const text = logs.text();
  const flat = text.toLowerCase().replace(/[\s-]/g, '');
  const forbidden = [
    PERSON.phoneDigits,
    PERSON.phoneE164,
    PERSON.phoneE164.slice(1),
    PERSON.email,
    PERSON.emailLocalPart,
    REFUSED.phone,
    REFUSED.email,
    ...Object.values(MESSAGE),
    '482913',
    '123456789',
    'GP-7781',
    apiKey,
    // The secret part alone (its prefix may be logged).
    apiKey.slice(-30),
    webhookSecret,
    webhookSecret.slice(-30),
    ...Object.values(SECRETS),
  ];
  for (const value of forbidden) {
    expect({ value, found: flat.includes(value.toLowerCase().replace(/[\s-]/g, '')) }).toEqual({
      value,
      found: false,
    });
  }
  // The foreign number refused, written without spaces.
  expect(flat).not.toContain('351912345678');

  // pg-boss jobs hold ids only, in their data and in what they keep of a failure.
  const jobs = await superuser.query<{ name: string; data: unknown; output: unknown }>(
    'SELECT name, data, output FROM pgboss.job',
  );
  expect(jobs.rows.length).toBeGreaterThan(0);
  const allowed = new Set(['deliveryId', 'notificationId', 'channel', 'dispatchId']);
  for (const job of jobs.rows) {
    const keys = job.data === null ? [] : Object.keys(job.data as object);
    expect({ name: job.name, keys: keys.filter((k) => !allowed.has(k)) }).toEqual({
      name: job.name,
      keys: [],
    });
  }
  const stored = JSON.stringify(jobs.rows).toLowerCase();
  for (const value of [
    PERSON.phoneDigits,
    PERSON.emailLocalPart,
    MESSAGE.sms,
    MESSAGE.emailSubject,
  ]) {
    expect(stored).not.toContain(value.toLowerCase());
  }
});
