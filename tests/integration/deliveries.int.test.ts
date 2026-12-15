/**
 * The delivery pipeline end to end with fake channel handlers: notifications accepted by
 * the real service, real pg-boss workers taking the jobs, the state machine writing the
 * changes, all against a real PostgreSQL set up like production (everything at run time
 * as avisa_app).
 *
 * The handlers are scripted per recipient phone number, so each test owns its deliveries
 * while the same workers run for the whole file.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { fakeChannelHandlers, defaultFakeResult } from '../../src/channels/fake.js';
import type { HandlerResult } from '../../src/channels/handler.js';
import { createPool } from '../../src/db/pool.js';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import {
  deliveryEventBus,
  type DeliveryStatusChanged,
} from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import {
  DeliveryBusyError,
  DeliveryThrottledError,
  deliveryProcessor,
  type DeliveryProcessor,
} from '../../src/modules/deliveries/processor.js';
import { pgDeliveryRepository } from '../../src/modules/deliveries/repository.js';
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
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { pgBossDeliveryQueue, type DeliveryJob } from '../../src/queue/delivery-queue.js';
import {
  startDeliveryWorkers,
  type DeliveryWorkerConfig,
} from '../../src/queue/delivery-workers.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const MAX_ATTEMPTS = 3;
const WORKER_CONFIG: DeliveryWorkerConfig = {
  channels: {
    sms: { concurrency: 3, maxAttempts: MAX_ATTEMPTS },
    email: { concurrency: 2, maxAttempts: MAX_ATTEMPTS },
    inapp: { concurrency: 2, maxAttempts: MAX_ATTEMPTS },
  },
  retryDelaySeconds: 1,
  retryDelayMaxSeconds: 1,
  // Short, so the crashed-worker test does not wait long for pg-boss to give up.
  jobExpireSeconds: 3,
  pollingIntervalSeconds: 0.5,
};
const HANGING_WORKER = fileURLToPath(new URL('./support/hanging-worker.ts', import.meta.url));

const { logger } = captureLogs();
let database: TestDatabase;
let appUrl: string;
/** The API side: accepts notifications and enqueues their jobs. */
let pool: pg.Pool;
let apiQueue: QueueRuntime;
let submitService: ReturnType<typeof notificationService>;
let principal: SystemPrincipal;

const metrics = deliveryMetrics();
const bus = deliveryEventBus(logger);
const published: DeliveryStatusChanged[] = [];
bus.subscribe((event) => {
  published.push(event);
});

// --- scripted handlers ---------------------------------------------------------------

type Step = HandlerResult | 'throw' | { waitMs: number; then: HandlerResult };
/** Per recipient phone: the outcomes of successive calls; default: the fake's own. */
const scripts = new Map<string, Step[]>();
/** Per delivery id: the calls made, in order. */
const calls = new Map<string, ('send' | 'poll')[]>();
/** Per delivery id: ambiguousAttempts as each call saw it. */
const ambiguousSeen = new Map<string, number[]>();

const handlers = fakeChannelHandlers({
  decide: async (delivery, { call }) => {
    calls.set(delivery.deliveryId, [...(calls.get(delivery.deliveryId) ?? []), call]);
    ambiguousSeen.set(delivery.deliveryId, [
      ...(ambiguousSeen.get(delivery.deliveryId) ?? []),
      delivery.ambiguousAttempts,
    ]);
    const script = scripts.get(delivery.recipient.phone ?? delivery.recipient.email ?? '');
    const step = script?.shift();
    if (step === undefined) return defaultFakeResult(delivery);
    if (step === 'throw') throw new Error('provider exploded');
    if ('waitMs' in step) {
      await new Promise((resolve) => setTimeout(resolve, step.waitMs));
      return step.then;
    }
    return step;
  },
});

// --- workers -------------------------------------------------------------------------

interface Worker {
  processor: DeliveryProcessor;
  stateMachine: DeliveryStateMachine;
  stop(): Promise<void>;
}

const workers: Worker[] = [];

async function startWorker(name: string): Promise<Worker> {
  const workerPool = createPool({ databaseUrl: appUrl, applicationName: name, logger, max: 12 });
  const runtime = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: `${name}-queue`,
    logger,
    boss: { supervise: true, superviseIntervalSeconds: 1, monitorIntervalSeconds: 1 },
  });
  runtime.start();
  const boss = await runtime.started();
  const stateMachine = deliveryStateMachine({ pool: workerPool, events: bus, metrics, logger });
  const processor = deliveryProcessor({
    pool: workerPool,
    repository: pgDeliveryRepository(),
    stateMachine,
    handlers,
    metrics,
    logger,
    maxAttempts: { sms: MAX_ATTEMPTS, email: MAX_ATTEMPTS, inapp: MAX_ATTEMPTS },
  });
  await startDeliveryWorkers(boss, processor, WORKER_CONFIG, logger);
  const worker: Worker = {
    processor,
    stateMachine,
    stop: async () => {
      await runtime.stop();
      await workerPool.end();
    },
  };
  workers.push(worker);
  return worker;
}

async function stopWorkers(): Promise<void> {
  await Promise.all(workers.splice(0).map((worker) => worker.stop()));
}

// --- setup ---------------------------------------------------------------------------

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  appUrl = database.roles.appUrl;

  pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test-api', logger });
  apiQueue = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: 'avisa-test-api-queue',
    logger,
  });
  apiQueue.start();
  await apiQueue.started();

  await pool.query(
    `INSERT INTO institutions (id, name, status, synced_at) VALUES ('inst-financas', 'Finanças', 'active', now())`,
  );
  const system = await pool.query<{ id: string }>(
    `INSERT INTO systems (name, display_name, institution_id) VALUES ('govpay', 'GovPay', 'inst-financas')
     RETURNING id`,
  );
  const systemId = system.rows[0]?.id ?? '';
  const sender = await pool.query<{ id: string }>(
    `INSERT INTO sms_senders (name) VALUES ('AVISA') RETURNING id`,
  );
  await pool.query('INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)', [
    systemId,
    sender.rows[0]?.id,
  ]);
  await pool.query('UPDATE systems SET default_sms_sender_id = $1 WHERE id = $2', [
    sender.rows[0]?.id,
    systemId,
  ]);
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
    queue: pgBossDeliveryQueue(apiQueue),
    logger,
    contentRetentionDays: 90,
    metrics,
  });
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await stopWorkers();
  await apiQueue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

// --- helpers -------------------------------------------------------------------------

let nextPhone = 9_900_000;
/** A new São Tomé mobile number for each notification, so each test scripts its own. */
function newPhone(): string {
  nextPhone += 1;
  return `+239${String(nextPhone)}`;
}

async function submit(
  channels: NotificationRequest['channels'] = ['sms'],
  phone = newPhone(),
  email = 'joana@example.org',
): Promise<{ notificationId: string; phone: string }> {
  const request: NotificationRequest = {
    channels,
    recipient: { phone, email, userId: 'user-1' },
    text: {
      sms: 'O seu pagamento foi recebido.',
      emailSubject: 'Pagamento recebido',
      emailText: 'O seu pagamento foi recebido.',
      inapp: 'O seu pagamento foi recebido.',
    },
  };
  const { notification } = await submitService.submit(principal, randomUUID(), request);
  return { notificationId: notification.id, phone };
}

interface DeliveryRow {
  id: string;
  channel: string;
  status: string;
  attempts: number;
  last_error: string | null;
  provider_reference: string | null;
  sms_parts: number | null;
}

async function deliveriesOf(notificationId: string): Promise<DeliveryRow[]> {
  const { rows } = await pool.query<DeliveryRow>(
    `SELECT id, channel, status, attempts, last_error, provider_reference, sms_parts
       FROM deliveries WHERE notification_id = $1 ORDER BY channel`,
    [notificationId],
  );
  return rows;
}

async function only(notificationId: string): Promise<DeliveryRow> {
  const [row] = await deliveriesOf(notificationId);
  if (row === undefined) throw new Error('no delivery');
  return row;
}

async function eventsOf(deliveryId: string) {
  const { rows } = await pool.query<{
    from_status: string | null;
    to_status: string;
    detail: string | null;
    applied: boolean;
  }>(
    `SELECT from_status, to_status, detail, applied FROM delivery_events
      WHERE delivery_id = $1 ORDER BY id`,
    [deliveryId],
  );
  return rows;
}

async function jobOf(deliveryId: string) {
  const { rows } = await pool.query<{ state: string; retry_count: number }>(
    'SELECT state, retry_count FROM pgboss.job WHERE id = $1',
    [deliveryId],
  );
  return rows[0];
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

const FINAL = new Set(['sent', 'delivered', 'failed']);

async function settled(notificationId: string): Promise<DeliveryRow[]> {
  return waitFor(`notification ${notificationId} to settle`, async () => {
    const rows = await deliveriesOf(notificationId);
    if (rows.length === 0 || rows.some((row) => !FINAL.has(row.status))) return undefined;
    // The job is completed once its run returns, just after the commit.
    for (const row of rows) {
      if ((await jobOf(row.id))?.state !== 'completed') return undefined;
    }
    return rows;
  });
}

function callsTo(deliveryId: string): ('send' | 'poll')[] {
  return calls.get(deliveryId) ?? [];
}

// --- tests ---------------------------------------------------------------------------

describe('delivery workers', () => {
  beforeAll(async () => {
    await startWorker('avisa-test-worker-1');
  });

  it('delivers each channel once, with its event, domain event and metrics', async () => {
    const before = metrics.snapshot();
    const { notificationId } = await submit(['sms', 'email', 'inapp']);

    const [sms, email, inapp] = await settled(notificationId);

    expect(sms).toMatchObject({ channel: 'sms', status: 'sent', attempts: 1, last_error: null });
    expect(sms?.provider_reference).toMatch(/^fake-/);
    expect(sms?.sms_parts).toBe(1);
    expect(email).toMatchObject({ channel: 'email', status: 'sent', attempts: 1, sms_parts: null });
    expect(inapp).toMatchObject({ channel: 'inapp', status: 'delivered', attempts: 1 });

    expect(await eventsOf(sms?.id ?? '')).toEqual([
      { from_status: null, to_status: 'queued', detail: null, applied: true },
      { from_status: 'queued', to_status: 'sent', detail: null, applied: true },
    ]);
    expect(
      published
        .filter((event) => event.notificationId === notificationId)
        .map((event) => [event.channel, event.from, event.to])
        .sort(),
    ).toEqual([
      ['email', 'queued', 'sent'],
      ['inapp', 'queued', 'delivered'],
      ['sms', 'queued', 'sent'],
    ]);

    const after = metrics.snapshot();
    expect(after.sms.queued - before.sms.queued).toBe(1);
    expect(after.sms.sent - before.sms.sent).toBe(1);
    expect(after.email.sent - before.email.sent).toBe(1);
    expect(after.inapp.delivered - before.inapp.delivered).toBe(1);
  });

  it('retries after an error and a thrown handler, then succeeds', async () => {
    const phone = newPhone();
    scripts.set(phone, [
      { outcome: 'retry', errorCode: 'UNITEL_THROTTLED' },
      'throw',
      { outcome: 'sent', providerRef: 'unitel-77', providerStatus: 'ACCEPTED', parts: 2 },
    ]);
    const retriesBefore = metrics.snapshot().sms.retries;

    const { notificationId } = await submit(['sms'], phone);
    const [sms] = await settled(notificationId);

    expect(sms).toMatchObject({
      status: 'sent',
      attempts: 3,
      last_error: null,
      provider_reference: 'unitel-77',
      sms_parts: 2,
    });
    expect(callsTo(sms?.id ?? '')).toEqual(['send', 'send', 'send']);
    expect((await eventsOf(sms?.id ?? '')).map((e) => e.to_status)).toEqual(['queued', 'sent']);
    expect(metrics.snapshot().sms.retries - retriesBefore).toBe(2);
    expect((await jobOf(sms?.id ?? ''))?.retry_count).toBe(2);
  });

  it('fails with the last error code once the attempts run out', async () => {
    const phone = newPhone();
    scripts.set(phone, [
      { outcome: 'retry', errorCode: 'UNITEL_503' },
      { outcome: 'retry', errorCode: 'UNITEL_503' },
      { outcome: 'retry', errorCode: 'UNITEL_TIMEOUT' },
      { outcome: 'sent' }, // never reached
    ]);

    const { notificationId } = await submit(['sms'], phone);
    const [sms] = await settled(notificationId);

    expect(sms).toMatchObject({
      status: 'failed',
      attempts: MAX_ATTEMPTS,
      last_error: 'UNITEL_TIMEOUT',
    });
    expect(callsTo(sms?.id ?? '')).toHaveLength(MAX_ATTEMPTS);
    expect(await eventsOf(sms?.id ?? '')).toEqual([
      { from_status: null, to_status: 'queued', detail: null, applied: true },
      { from_status: 'queued', to_status: 'failed', detail: 'UNITEL_TIMEOUT', applied: true },
    ]);
  });

  it('fails at once on a permanent refusal', async () => {
    const phone = newPhone();
    scripts.set(phone, [{ outcome: 'failed', errorCode: 'UNITEL_INVALID_NUMBER' }]);

    const { notificationId } = await submit(['sms'], phone);
    const [sms] = await settled(notificationId);

    expect(sms).toMatchObject({
      status: 'failed',
      attempts: 1,
      last_error: 'UNITEL_INVALID_NUMBER',
    });
    expect(callsTo(sms?.id ?? '')).toEqual(['send']);
    expect((await jobOf(sms?.id ?? ''))?.retry_count).toBe(0);
  });

  it('polls instead of sending again when the provider accepted an earlier attempt', async () => {
    const phone = newPhone();
    scripts.set(phone, [
      // Ambiguous: the provider gave a reference but no clear answer.
      { outcome: 'retry', errorCode: 'UNITEL_TIMEOUT', providerRef: 'unitel-88' },
      { outcome: 'sent', providerStatus: 'ACCEPTED' },
    ]);

    const { notificationId } = await submit(['sms'], phone);
    const [sms] = await settled(notificationId);

    expect(callsTo(sms?.id ?? '')).toEqual(['send', 'poll']);
    expect(sms).toMatchObject({ status: 'sent', attempts: 1, provider_reference: 'unitel-88' });
  });

  it('counts an ambiguous attempt and tells the handler on the next run', async () => {
    const phone = newPhone();
    scripts.set(phone, [
      { outcome: 'retry', errorCode: 'UNITEL_TIMEOUT', ambiguous: true },
      { outcome: 'sent', providerRef: 'unitel-111' },
    ]);

    const { notificationId } = await submit(['sms'], phone);
    const [sms] = await settled(notificationId);

    expect(callsTo(sms?.id ?? '')).toEqual(['send', 'send']);
    expect(ambiguousSeen.get(sms?.id ?? '')).toEqual([0, 1]);
    expect(sms).toMatchObject({ status: 'sent', attempts: 2, provider_reference: 'unitel-111' });
  });

  it('does not fail a delivery whose last attempt may have reached the provider', async () => {
    const phone = newPhone();
    scripts.set(phone, [
      { outcome: 'retry', errorCode: 'UNITEL_HTTP_503' },
      { outcome: 'retry', errorCode: 'UNITEL_HTTP_503' },
      { outcome: 'retry', errorCode: 'UNITEL_TIMEOUT', ambiguous: true },
    ]);

    const { notificationId } = await submit(['sms'], phone);
    const row = await only(notificationId);
    await waitFor('the job to complete', async () =>
      (await jobOf(row.id))?.state === 'completed' ? true : undefined,
    );

    expect(await only(notificationId)).toMatchObject({
      status: 'queued',
      attempts: MAX_ATTEMPTS,
      last_error: 'AWAITING_DELIVERY_REPORT',
    });
    expect((await eventsOf(row.id)).map((e) => e.to_status)).toEqual(['queued']);
  });

  it('lets two workers share the queues without handling a delivery twice', async () => {
    await startWorker('avisa-test-worker-2');
    const notifications = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const phone = newPhone();
        scripts.set(phone, [{ waitMs: 50, then: { outcome: 'sent', providerRef: randomUUID() } }]);
        return (await submit(['sms'], phone)).notificationId;
      }),
    );

    for (const notificationId of notifications) {
      const [sms] = await settled(notificationId);
      expect(callsTo(sms?.id ?? '')).toEqual(['send']);
      expect((await eventsOf(sms?.id ?? '')).map((e) => e.to_status)).toEqual(['queued', 'sent']);
    }
  });

  it('refuses a second worker on a delivery another worker is sending', async () => {
    const phone = newPhone();
    scripts.set(phone, [{ waitMs: 1_500, then: { outcome: 'sent', providerRef: 'unitel-99' } }]);
    const { notificationId } = await submit(['sms'], phone);
    const deliveryId = await waitFor('the first worker to start sending', async () => {
      const row = await only(notificationId);
      return callsTo(row.id).length === 1 ? row.id : undefined;
    });

    // The same job again, as pg-boss would hand it over after an expiry.
    const job = {
      id: deliveryId,
      data: { deliveryId, notificationId, channel: 'sms' } satisfies DeliveryJob,
      retryCount: 1,
      retryLimit: 4,
      signal: new AbortController().signal,
    };
    const second = workers[1] ?? workers[0];
    if (second === undefined) throw new Error('no worker');
    await expect(second.processor.process(job)).rejects.toBeInstanceOf(DeliveryBusyError);

    const [sms] = await settled(notificationId);
    expect(sms).toMatchObject({ status: 'sent', attempts: 1 });
    // Once it is sent, the job again is harmless.
    await expect(second.processor.process(job)).resolves.toBe('skipped');
    expect(callsTo(deliveryId)).toEqual(['send']);
  });

  it('records a late update that would go backwards, without applying it', async () => {
    const { notificationId } = await submit(['sms', 'inapp']);
    const [sms, inapp] = await settled(notificationId);
    const machine = workers[0]?.stateMachine;
    if (machine === undefined || sms === undefined || inapp === undefined) throw new Error('setup');
    const publishedBefore = published.length;

    // A delivery report proves the SMS was delivered (T2.3 will do this).
    const delivered = await machine.transition({
      deliveryId: sms.id,
      to: 'delivered',
      providerStatus: 'DELIVRD',
    });
    expect(delivered.kind).toBe('applied');

    // Then a late "sent" for it, a duplicate "delivered", and a "failed" for the in-app one.
    expect(
      await machine.transition({ deliveryId: sms.id, to: 'sent', providerStatus: 'ACCEPTED' }),
    ).toMatchObject({ kind: 'ignored', status: 'delivered' });
    expect(await machine.transition({ deliveryId: sms.id, to: 'delivered' })).toEqual({
      kind: 'unchanged',
      status: 'delivered',
    });
    expect(
      await machine.transition({ deliveryId: inapp.id, to: 'failed', errorCode: 'LATE' }),
    ).toMatchObject({ kind: 'ignored', status: 'delivered' });

    expect((await only(notificationId)).status).toBe('delivered');
    expect(await eventsOf(sms.id)).toEqual([
      { from_status: null, to_status: 'queued', detail: null, applied: true },
      { from_status: 'queued', to_status: 'sent', detail: null, applied: true },
      { from_status: 'sent', to_status: 'delivered', detail: null, applied: true },
      { from_status: 'delivered', to_status: 'sent', detail: null, applied: false },
    ]);
    // Only the applied change was published.
    expect(published.slice(publishedBefore).map((e) => [e.deliveryId, e.from, e.to])).toEqual([
      [sms.id, 'sent', 'delivered'],
    ]);
  });

  afterAll(async () => {
    await stopWorkers();
  });
});

describe('a throttled run and the provider-call hook', () => {
  // No worker runs here: the test calls the processor itself, so nothing else touches the job.
  let processor: DeliveryProcessor;
  let workerPool: pg.Pool;

  beforeAll(() => {
    workerPool = createPool({
      databaseUrl: appUrl,
      applicationName: 'avisa-test-throttle',
      logger,
    });
    processor = deliveryProcessor({
      pool: workerPool,
      repository: pgDeliveryRepository(),
      stateMachine: deliveryStateMachine({ pool: workerPool, events: bus, metrics, logger }),
      handlers,
      metrics,
      logger,
      maxAttempts: { sms: MAX_ATTEMPTS, email: MAX_ATTEMPTS, inapp: MAX_ATTEMPTS },
    });
  });

  afterAll(async () => {
    await workerPool.end();
  });

  async function queuedEmail(steps: Step[] = []) {
    // An e-mail delivery carries no phone: the script is keyed by its address instead.
    const email = `${randomUUID()}@example.org`;
    scripts.set(email, steps);
    const { notificationId } = await submit(['email'], newPhone(), email);
    const row = await only(notificationId);
    const job = (retryCount: number, onProviderCall?: () => void) => ({
      id: row.id,
      data: { deliveryId: row.id, notificationId, channel: 'email' } satisfies DeliveryJob,
      retryCount,
      retryLimit: 4,
      signal: new AbortController().signal,
      ...(onProviderCall === undefined ? {} : { onProviderCall }),
    });
    return { row, notificationId, job };
  }

  it.each([0, 4])(
    'keeps a throttled delivery queued, with no attempt counted (run %i of 4)',
    async (retryCount) => {
      const { row, notificationId, job } = await queuedEmail([
        { outcome: 'throttled', errorCode: 'SMTP_RATE_LIMITED' },
      ]);
      const retriesBefore = metrics.snapshot().email.retries;
      const publishedBefore = published.length;

      const run = processor.process(job(retryCount));
      await expect(run).rejects.toBeInstanceOf(DeliveryThrottledError);
      await expect(run).rejects.toMatchObject({ errorCode: 'SMTP_RATE_LIMITED' });

      expect(await only(notificationId)).toMatchObject({
        status: 'queued',
        attempts: 0,
        last_error: 'SMTP_RATE_LIMITED',
      });
      expect((await eventsOf(row.id)).map((e) => e.to_status)).toEqual(['queued']);
      expect(published.length).toBe(publishedBefore);
      expect(metrics.snapshot().email.retries).toBe(retriesBefore);
    },
  );

  it('calls onProviderCall once for a queued delivery', async () => {
    const { job } = await queuedEmail();
    let providerCalls = 0;
    const onProviderCall = () => {
      providerCalls += 1;
    };

    await expect(processor.process(job(0, onProviderCall))).resolves.toBe('sent');

    expect(providerCalls).toBe(1);
  });

  it('does not call onProviderCall for a delivery that is already sent', async () => {
    const { job } = await queuedEmail();
    await processor.process(job(0));
    let providerCalls = 0;
    const onProviderCall = () => {
      providerCalls += 1;
    };

    await expect(processor.process(job(1, onProviderCall))).resolves.toBe('skipped');

    expect(providerCalls).toBe(0);
  });

  it('does not call onProviderCall when another worker holds the delivery', async () => {
    const { row, job } = await queuedEmail();
    const holder = await workerPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM deliveries WHERE id = $1 FOR UPDATE', [row.id]);
      let providerCalls = 0;
      const onProviderCall = () => {
        providerCalls += 1;
      };

      await expect(processor.process(job(1, onProviderCall))).rejects.toBeInstanceOf(
        DeliveryBusyError,
      );

      expect(providerCalls).toBe(0);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });
});

describe('a worker killed mid-job', () => {
  let child: ChildProcess | undefined;

  afterAll(async () => {
    child?.kill('SIGKILL');
    await stopWorkers();
  });

  it('is replaced: pg-boss expires its job and another worker sends it once', async () => {
    // No worker runs now: these jobs wait in the queue.
    const lost = await submit(['sms']);
    const { notificationId } = await submit(['sms']);
    const target = await only(notificationId);

    // A dead-lettered job fails its delivery while it is still queued.
    const lostDelivery = await only(lost.notificationId);
    const machine = deliveryStateMachine({ pool, events: bus, metrics, logger });
    const deadLetters = deliveryProcessor({
      pool,
      repository: pgDeliveryRepository(),
      stateMachine: machine,
      handlers,
      metrics,
      logger,
      maxAttempts: { sms: 3, email: 3, inapp: 3 },
    });
    await deadLetters.processDeadLetter({
      id: lostDelivery.id,
      data: { deliveryId: lostDelivery.id, notificationId: lost.notificationId, channel: 'sms' },
    });
    expect(await only(lost.notificationId)).toMatchObject({
      status: 'failed',
      last_error: 'WORKER_LOST',
    });

    // Worker A, in its own process, takes the job and hangs inside the provider call.
    const worker = spawn(process.execPath, ['--import', 'tsx', HANGING_WORKER], {
      env: { ...process.env, DATABASE_URL: appUrl, WORKER_CONFIG: JSON.stringify(WORKER_CONFIG) },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    child = worker;
    let output = '';
    worker.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    await waitFor('worker A to take the job', () =>
      Promise.resolve(output.includes(`SENDING ${target.id}`) ? true : undefined),
    );
    expect((await jobOf(target.id))?.state).toBe('active');

    // Killed: no graceful stop, its connections (and the delivery's lock) just drop.
    worker.kill('SIGKILL');
    child = undefined;

    // Worker B, here, supervises pg-boss: the job expires and runs again.
    await startWorker('avisa-test-worker-b');
    const [sms] = await settled(notificationId);

    expect(sms).toMatchObject({ status: 'sent', attempts: 1 });
    expect(callsTo(target.id)).toEqual(['send']); // A's call is not counted here: it never answered
    expect((await jobOf(target.id))?.retry_count).toBe(1);
    expect((await eventsOf(target.id)).map((e) => e.to_status)).toEqual(['queued', 'sent']);
    // The dead-lettered delivery's own job, run now, changes nothing.
    expect((await settled(lost.notificationId))[0]).toMatchObject({ status: 'failed' });
    expect(callsTo(lostDelivery.id)).toEqual([]);
  }, 60_000);
});
