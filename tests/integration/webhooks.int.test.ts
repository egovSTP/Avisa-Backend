/**
 * Status webhooks end to end (T1.6): notifications accepted by the real service, status
 * changes written by the real state machine with the webhook recorder in its transaction,
 * and a real pg-boss webhook worker calling a local receiver over HTTP. Against a real
 * PostgreSQL set up like production (everything at run time as avisa_app).
 *
 * Each notification posts to its own path on the receiver, so each test scripts and reads
 * its own webhooks while the same worker runs for the whole file. The receiver listens on
 * 127.0.0.1, which the SSRF guard refuses unless allowlisted: the worker allowlists it.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import { createPool } from '../../src/db/pool.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import {
  deliveryStateMachine,
  type DeliveryStateMachine,
} from '../../src/modules/deliveries/state-machine.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import type { NotificationRequest } from '../../src/modules/notifications/schemas.js';
import { notificationService } from '../../src/modules/notifications/service.js';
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
import { verifySignature } from '../../src/modules/webhooks/signature.js';
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { pgBossDeliveryQueue } from '../../src/queue/delivery-queue.js';
import { pgBossWebhookQueue } from '../../src/queue/webhook-queue.js';
import { startWebhookWorkers } from '../../src/queue/webhook-workers.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const MAX_ATTEMPTS = 3;
const masterKey = parseMasterKey(randomBytes(32).toString('base64'));

const logs = captureLogs();
const { logger } = logs;
let database: TestDatabase;
let pool: pg.Pool;
let apiQueue: QueueRuntime;
let workerQueue: QueueRuntime;
let workerPool: pg.Pool;
let stateMachine: DeliveryStateMachine;
let submitService: ReturnType<typeof notificationService>;
let secrets: ReturnType<typeof webhookSecretService>;
let govpay: SystemPrincipal;
let semSegredo: SystemPrincipal;
/** The secret GovPay verifies its webhooks with. */
let govpaySecret: string;

// --- the receiving system ------------------------------------------------------------

interface Received {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Per path: the status codes of successive answers; default 200. */
const scripts = new Map<string, number[]>();
const received: Received[] = [];
let receiver: http.Server;
let baseUrl: string;

function receivedOn(path: string): Received[] {
  return received.filter((request) => request.path === path);
}

// --- setup ---------------------------------------------------------------------------

async function insertSystem(name: string): Promise<SystemPrincipal> {
  const system = await pool.query<{ id: string }>(
    `INSERT INTO systems (name, display_name, institution_id) VALUES ($1, $1, 'inst-financas')
     RETURNING id`,
    [name],
  );
  const systemId = system.rows[0]?.id ?? '';
  const sender = await pool.query<{ id: string }>(
    `INSERT INTO sms_senders (name) VALUES ($1) RETURNING id`,
    [`S${name.slice(0, 10).toUpperCase()}`],
  );
  await pool.query('INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)', [
    systemId,
    sender.rows[0]?.id,
  ]);
  await pool.query('UPDATE systems SET default_sms_sender_id = $1 WHERE id = $2', [
    sender.rows[0]?.id,
    systemId,
  ]);
  return {
    kind: 'system',
    systemId,
    systemName: name,
    institutionId: 'inst-financas',
    apiKeyPrefix: 'avisa_test0000',
  };
}

beforeAll(async () => {
  receiver = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = req.url ?? '';
      received.push({ path, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      const status = scripts.get(path)?.shift() ?? 200;
      res.writeHead(status, { 'Content-Type': 'text/plain' }).end('ok');
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}`;

  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  const appUrl = database.roles.appUrl;

  pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test-api', logger });
  apiQueue = createQueueRuntime({ databaseUrl: appUrl, applicationName: 'api-queue', logger });
  apiQueue.start();
  await apiQueue.started();

  await pool.query(
    `INSERT INTO institutions (id, name, status, synced_at) VALUES ('inst-financas', 'Finanças', 'active', now())`,
  );
  govpay = await insertSystem('govpay');
  semSegredo = await insertSystem('semsegredo');

  const metrics = deliveryMetrics();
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
    queue: pgBossDeliveryQueue(apiQueue),
    logger,
    contentRetentionDays: 90,
    metrics,
  });
  secrets = webhookSecretService(pool, masterKey);
  govpaySecret = (await secrets.issue('govpay')).secret;

  // The worker side: the state machine records webhooks, the webhook worker sends them.
  // No delivery worker runs: the tests move the deliveries themselves.
  workerPool = createPool({ databaseUrl: appUrl, applicationName: 'worker', logger, max: 10 });
  workerQueue = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: 'worker-queue',
    logger,
    boss: { supervise: true, superviseIntervalSeconds: 1, monitorIntervalSeconds: 1 },
  });
  workerQueue.start();
  const boss = await workerQueue.started();
  const repository = pgWebhookRepository();
  const queue = pgBossWebhookQueue(workerQueue);
  stateMachine = deliveryStateMachine({
    pool: workerPool,
    events: deliveryEventBus(logger),
    metrics,
    logger,
    inTransaction: [webhookRecorder(repository, queue)],
  });
  const processor = webhookProcessor({
    pool: workerPool,
    repository,
    queue,
    sender: httpWebhookSender,
    masterKey,
    policy: { requireHttps: false, allowedHosts: ['127.0.0.1'] },
    logger,
    maxAttempts: MAX_ATTEMPTS,
    maxAgeHours: 24,
    timeoutSeconds: 5,
  });
  await startWebhookWorkers(
    boss,
    processor,
    {
      concurrency: 3,
      maxAttempts: MAX_ATTEMPTS,
      retryDelaySeconds: 1,
      retryDelayMaxSeconds: 1,
      timeoutSeconds: 5,
      pollingIntervalSeconds: 0.5,
    },
    logger,
  );
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await workerQueue.stop().catch(() => undefined);
  await workerPool.end().catch(() => undefined);
  await apiQueue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await database.stop();
  await new Promise((resolve) => receiver.close(resolve));
}, DATABASE_SETUP_TIMEOUT_MS);

// --- helpers -------------------------------------------------------------------------

let nextPhone = 9_800_000;

async function submit(
  options: {
    principal?: SystemPrincipal;
    callback?: string | null;
    channels?: NotificationRequest['channels'];
  } = {},
): Promise<{ notificationId: string; deliveryId: string; path: string; phone: string }> {
  nextPhone += 1;
  const phone = `+239${String(nextPhone)}`;
  const path = `/hook/${randomUUID()}`;
  const callback = options.callback === undefined ? `${baseUrl}${path}` : options.callback;
  const request: NotificationRequest = {
    channels: options.channels ?? ['sms'],
    recipient: { phone, userId: 'user-1' },
    text: { sms: 'O seu pagamento foi recebido.', inapp: 'O seu pagamento foi recebido.' },
    reference: 'ordem-42',
    ...(callback === null ? {} : { callbackUrl: callback }),
  };
  const { notification } = await submitService.submit(
    options.principal ?? govpay,
    randomUUID(),
    request,
  );
  const { rows } = await pool.query<{ id: string }>(
    'SELECT id FROM deliveries WHERE notification_id = $1 ORDER BY channel LIMIT 1',
    [notification.id],
  );
  return { notificationId: notification.id, deliveryId: rows[0]?.id ?? '', path, phone };
}

interface DispatchRow {
  id: string;
  status: string;
  attempts: number;
  last_error: string | null;
  last_response_status: number | null;
}

async function dispatchesOf(notificationId: string): Promise<DispatchRow[]> {
  const { rows } = await pool.query<DispatchRow>(
    `SELECT id, status, attempts, last_error, last_response_status FROM webhook_dispatches
      WHERE notification_id = $1 ORDER BY delivery_event_id`,
    [notificationId],
  );
  return rows;
}

async function attemptsOf(dispatchId: string) {
  const { rows } = await pool.query<{
    attempt: number;
    response_status: number | null;
    error: string | null;
  }>(
    'SELECT attempt, response_status, error FROM webhook_attempts WHERE dispatch_id = $1 ORDER BY attempt',
    [dispatchId],
  );
  return rows;
}

/** Polls until check() returns a value (not undefined), or fails after timeoutMs. */
async function waitFor<T>(
  what: string,
  check: () => Promise<T | undefined>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Waits until every dispatch of the notification is finished, and returns them. */
async function finished(notificationId: string, count: number): Promise<DispatchRow[]> {
  return waitFor(`the webhooks of ${notificationId}`, async () => {
    const rows = await dispatchesOf(notificationId);
    return rows.length === count && rows.every((row) => row.status !== 'pending')
      ? rows
      : undefined;
  });
}

function bodyOf(request: Received | undefined): Record<string, unknown> {
  if (request === undefined) throw new Error('no request');
  return JSON.parse(request.body) as Record<string, unknown>;
}

// --- tests ---------------------------------------------------------------------------

describe('status webhooks', () => {
  it('posts a signed webhook for a status change, without content or recipient', async () => {
    const { notificationId, deliveryId, path, phone } = await submit();

    await stateMachine.transition({ deliveryId, to: 'sent', providerRef: 'u-1', parts: 1 });
    const [dispatch] = await finished(notificationId, 1);

    expect(dispatch).toMatchObject({ status: 'succeeded', attempts: 1, last_response_status: 200 });
    const [request] = receivedOn(path);
    expect(request?.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(request?.headers['avisa-event-id']).toBe(dispatch?.id);
    const signature = request?.headers['avisa-signature'];
    expect(typeof signature).toBe('string');
    expect(verifySignature(String(signature), request?.body ?? '', govpaySecret)).toBe(true);
    expect(verifySignature(String(signature), request?.body ?? '', 'whsec_wrong')).toBe(false);

    const body = bodyOf(request);
    expect(body).toEqual({
      notificationId,
      reference: 'ordem-42',
      channel: 'sms',
      status: 'sent',
      previousStatus: 'queued',
      at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) as unknown,
      parts: 1,
    });
    expect(request?.body).not.toContain(phone.slice(4));
    expect(request?.body).not.toContain('pagamento');
    expect(await attemptsOf(dispatch?.id ?? '')).toEqual([
      { attempt: 1, response_status: 200, error: null },
    ]);
  });

  it('reports a failure with its error code', async () => {
    const { notificationId, deliveryId, path } = await submit();

    await stateMachine.transition({ deliveryId, to: 'failed', errorCode: 'UNITEL_INVALID_NUMBER' });
    await finished(notificationId, 1);

    expect(bodyOf(receivedOn(path)[0])).toMatchObject({
      status: 'failed',
      previousStatus: 'queued',
      errorCode: 'UNITEL_INVALID_NUMBER',
    });
  });

  it('retries after a 500, with the same event id, then succeeds', async () => {
    const { notificationId, deliveryId, path } = await submit();
    scripts.set(path, [500]);

    await stateMachine.transition({ deliveryId, to: 'sent', providerRef: 'u-2' });
    const [dispatch] = await finished(notificationId, 1);

    expect(dispatch).toMatchObject({ status: 'succeeded', attempts: 2, last_error: null });
    const requests = receivedOn(path);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.headers['avisa-event-id']).toBe(requests[1]?.headers['avisa-event-id']);
    expect(await attemptsOf(dispatch?.id ?? '')).toEqual([
      { attempt: 1, response_status: 500, error: 'HTTP_500' },
      { attempt: 2, response_status: 200, error: null },
    ]);
  });

  it('gives up after the maximum number of attempts', async () => {
    const { notificationId, deliveryId, path } = await submit();
    scripts.set(path, [503, 503, 503, 503]);

    await stateMachine.transition({ deliveryId, to: 'sent', providerRef: 'u-3' });
    const [dispatch] = await finished(notificationId, 1);

    expect(dispatch).toMatchObject({
      status: 'failed',
      attempts: MAX_ATTEMPTS,
      last_error: 'HTTP_503',
      last_response_status: 503,
    });
    expect(receivedOn(path)).toHaveLength(MAX_ATTEMPTS);
    const { rows } = await pool.query<{ state: string }>(
      'SELECT state FROM pgboss.job WHERE id = $1',
      [dispatch?.id],
    );
    expect(rows[0]?.state).toBe('completed');
  });

  it("delivers one notification's events in order, even when the first is retried", async () => {
    const { notificationId, deliveryId, path } = await submit();
    scripts.set(path, [500, 500]);

    await stateMachine.transition({ deliveryId, to: 'sent', providerRef: 'u-4' });
    await stateMachine.transition({ deliveryId, to: 'delivered', providerStatus: 'DELIVRD' });
    const dispatches = await finished(notificationId, 2);

    expect(dispatches.map((row) => row.status)).toEqual(['succeeded', 'succeeded']);
    expect(receivedOn(path).map((request) => bodyOf(request).status)).toEqual([
      'sent',
      'sent',
      'sent',
      'delivered',
    ]);
  });

  it('orders the events of several channels of one notification', async () => {
    const { notificationId, path } = await submit({ channels: ['sms', 'inapp'] });
    const { rows } = await pool.query<{ id: string; channel: string }>(
      'SELECT id, channel FROM deliveries WHERE notification_id = $1 ORDER BY channel',
      [notificationId],
    );
    const inapp = rows.find((row) => row.channel === 'inapp')?.id ?? '';
    const sms = rows.find((row) => row.channel === 'sms')?.id ?? '';
    scripts.set(path, [500]);

    await stateMachine.transition({ deliveryId: sms, to: 'sent', providerRef: 'u-5' });
    await stateMachine.transition({ deliveryId: inapp, to: 'delivered' });
    await stateMachine.transition({ deliveryId: sms, to: 'delivered' });
    await finished(notificationId, 3);

    expect(
      receivedOn(path).map(
        (request) => `${String(bodyOf(request).channel)}:${String(bodyOf(request).status)}`,
      ),
    ).toEqual(['sms:sent', 'sms:sent', 'inapp:delivered', 'sms:delivered']);
  });

  it('refuses a private address that is not on the allowlist, without calling it', async () => {
    const { notificationId, deliveryId } = await submit({ callback: 'http://10.255.255.1/hook' });

    await stateMachine.transition({ deliveryId, to: 'sent', providerRef: 'u-6' });
    const [dispatch] = await finished(notificationId, 1);

    expect(dispatch).toMatchObject({
      status: 'failed',
      attempts: 1,
      last_error: 'URL_NOT_ALLOWED',
    });
    expect(await attemptsOf(dispatch?.id ?? '')).toEqual([
      { attempt: 1, response_status: null, error: 'URL_NOT_ALLOWED' },
    ]);
  });

  it('records nothing when neither the notification nor its system has a webhook URL', async () => {
    const { notificationId, deliveryId } = await submit({ callback: null });

    await stateMachine.transition({ deliveryId, to: 'sent', providerRef: 'u-7' });

    expect(await dispatchesOf(notificationId)).toEqual([]);
  });

  it("uses the system's webhook URL when the notification gives none", async () => {
    const path = `/system/${randomUUID()}`;
    await pool.query('UPDATE systems SET webhook_url = $1 WHERE id = $2', [
      `${baseUrl}${path}`,
      govpay.systemId,
    ]);
    try {
      const { notificationId, deliveryId } = await submit({ callback: null });

      await stateMachine.transition({ deliveryId, to: 'sent', providerRef: 'u-8' });
      await finished(notificationId, 1);

      expect(receivedOn(path)).toHaveLength(1);
    } finally {
      await pool.query('UPDATE systems SET webhook_url = NULL WHERE id = $1', [govpay.systemId]);
    }
  });

  it('does not report a late update that is not applied', async () => {
    const { notificationId, deliveryId } = await submit();

    await stateMachine.transition({ deliveryId, to: 'delivered' });
    await stateMachine.transition({ deliveryId, to: 'sent', providerRef: 'late' });
    await finished(notificationId, 1);

    expect(await dispatchesOf(notificationId)).toHaveLength(1);
  });

  it('fails at once, unsigned never sent, when the system has no secret', async () => {
    const { notificationId, deliveryId, path } = await submit({ principal: semSegredo });

    await stateMachine.transition({ deliveryId, to: 'sent', providerRef: 'u-9' });
    const [dispatch] = await finished(notificationId, 1);

    expect(dispatch).toMatchObject({
      status: 'failed',
      attempts: 0,
      last_error: 'NO_WEBHOOK_SECRET',
    });
    expect(receivedOn(path)).toHaveLength(0);
  });

  it('signs with the old and the new secret during a rotation', async () => {
    const rotated = await secrets.rotate('govpay', 1);
    try {
      const { notificationId, deliveryId, path } = await submit();

      await stateMachine.transition({ deliveryId, to: 'sent', providerRef: 'u-10' });
      await finished(notificationId, 1);

      const [request] = receivedOn(path);
      const signature = String(request?.headers['avisa-signature']);
      expect(signature.match(/v1=/g)).toHaveLength(2);
      expect(verifySignature(signature, request?.body ?? '', rotated.secret)).toBe(true);
      expect(verifySignature(signature, request?.body ?? '', govpaySecret)).toBe(true);

      expect((await secrets.list('govpay')).map((secret) => secret.expiresAt === null)).toEqual([
        true,
        false,
      ]);
    } finally {
      govpaySecret = rotated.secret;
    }
  });

  it('stores the secrets encrypted', async () => {
    const { rows } = await pool.query<{ encrypted: Buffer }>(
      'SELECT encrypted FROM system_webhook_secrets WHERE system_id = $1',
      [govpay.systemId],
    );

    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.encrypted.includes(Buffer.from(govpaySecret))).toBe(false);
  });

  it('never logs the webhook URL path, the secret or the body', () => {
    const text = logs.text();

    expect(text).toContain('webhook delivered');
    expect(text).not.toContain('/hook/');
    expect(text).not.toContain(govpaySecret);
    expect(text).not.toContain('ordem-42');
  });
});
