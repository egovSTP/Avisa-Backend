/**
 * The hourly e-mail rate limit (T3.2) end to end: the acceptance criteria.
 *
 * Notifications are accepted by the real notification service and enqueued on pg-boss.
 * Two independent worker instances, each with its own pool, its own pg-boss, its own
 * delivery processor, its own rate gate and its own e-mail fetch loops, share one budget
 * through PostgreSQL. The e-mail handler is the fake, counting every call, against a real
 * PostgreSQL set up like production (everything at run time as avisa_app).
 *
 * Absence ("nothing else is sent") is never shown by sleeping: the gates are watched until
 * both instances have been refused, then the loops are stopped (stop() waits for every
 * running job) and the calls counted.
 */
import { once } from 'node:events';
import type { Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { JobAttempt, PgBoss } from 'pg-boss';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import { emailRateBudget, type EmailRateConfig } from '../../src/channels/email/rate-budget.js';
import {
  emailRateGate,
  type EmailRateGate,
  type Reservation,
} from '../../src/channels/email/rate-gate.js';
import { defaultFakeResult, fakeChannelHandlers } from '../../src/channels/fake.js';
import type { HandlerResult } from '../../src/channels/handler.js';
import { createPool } from '../../src/db/pool.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import {
  deliveryProcessor,
  type DeliveryProcessor,
} from '../../src/modules/deliveries/processor.js';
import { pgDeliveryRepository } from '../../src/modules/deliveries/repository.js';
import { deliveryStateMachine } from '../../src/modules/deliveries/state-machine.js';
import { workerHealthServer } from '../../src/modules/health/worker-server.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import { notificationService } from '../../src/modules/notifications/service.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import { pgSuppressionLookup } from '../../src/modules/suppressions/repository.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { DELIVERY_QUEUES, pgBossDeliveryQueue } from '../../src/queue/delivery-queue.js';
import { startDeliveryWorkers } from '../../src/queue/delivery-workers.js';
import {
  startEmailWorker,
  type EmailWorker,
  type EmailWorkerBoss,
} from '../../src/queue/email-worker.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const MAX_ATTEMPTS = 3;
const COOLDOWN_MINUTES = 15;
const URGENT_TEMPLATE = 'codigo-acesso';
const QUEUE = DELIVERY_QUEUES.email;

const { logger } = captureLogs();
let database: TestDatabase;
let appUrl: string;
/** The API side: accepts notifications and enqueues their jobs. */
let pool: pg.Pool;
/** The superuser: only to make a pg-boss job due, which the test may not wait 15 minutes for. */
let admin: pg.Pool;
let apiQueue: QueueRuntime;
let submitService: ReturnType<typeof notificationService>;
let principal: SystemPrincipal;

// --- the fake e-mail handler -----------------------------------------------------------

interface Send {
  worker: string;
  deliveryId: string;
}
/** Every handler send call, in order, from both instances. */
const sends: Send[] = [];
/** Per recipient address: the outcomes of successive calls; default: the fake's own. */
const scripts = new Map<string, HandlerResult[]>();
/**
 * Per recipient address: the next send waits for this before it answers, ignoring the
 * run's abort signal, as the SMTP handler does.
 */
const holds = new Map<string, Promise<void>>();

function countingHandlers(worker: string) {
  return fakeChannelHandlers({
    decide: async (delivery, { call }) => {
      if (call === 'send') sends.push({ worker, deliveryId: delivery.deliveryId });
      const email = delivery.recipient.email ?? '';
      const hold = call === 'send' ? holds.get(email) : undefined;
      if (hold !== undefined) {
        holds.delete(email);
        await hold;
      }
      const step = scripts.get(email)?.shift();
      return step ?? defaultFakeResult(delivery);
    },
  });
}

// --- two worker instances ---------------------------------------------------------------

interface Instance {
  name: string;
  pool: pg.Pool;
  runtime: QueueRuntime;
  boss: PgBoss;
  processor: DeliveryProcessor;
}

let instances: Instance[] = [];

async function startInstance(name: string): Promise<Instance> {
  const instancePool = createPool({ databaseUrl: appUrl, applicationName: name, logger, max: 12 });
  const runtime = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: `${name}-queue`,
    logger,
    boss: { supervise: true, superviseIntervalSeconds: 1, monitorIntervalSeconds: 1 },
  });
  runtime.start();
  const boss = await runtime.started();
  const metrics = deliveryMetrics();
  const processor = deliveryProcessor({
    pool: instancePool,
    repository: pgDeliveryRepository(),
    stateMachine: deliveryStateMachine({
      pool: instancePool,
      events: deliveryEventBus(logger),
      metrics,
      logger,
    }),
    handlers: countingHandlers(name),
    metrics,
    logger,
    maxAttempts: { sms: MAX_ATTEMPTS, email: MAX_ATTEMPTS, inapp: MAX_ATTEMPTS },
  });
  // As src/worker.ts: the queue's settings, but its jobs are fetched by the e-mail loop.
  await startDeliveryWorkers(
    boss,
    processor,
    {
      channels: { email: { concurrency: 3, maxAttempts: MAX_ATTEMPTS } },
      retryDelaySeconds: 1,
      retryDelayMaxSeconds: 1,
      jobExpireSeconds: 30,
      fetchLoopChannels: ['email'],
    },
    logger,
  );
  return { name, pool: instancePool, runtime, boss, processor };
}

interface Observed {
  worker: string;
  kind: Reservation['kind'];
}
/** Every reservation answer, from both instances, in order. */
const reservations: Observed[] = [];
let gates: EmailRateGate[] = [];
const emailWorkers: EmailWorker[] = [];

/** A gate that records each answer it gives. */
function observed(gate: EmailRateGate, worker: string): EmailRateGate {
  return {
    ...gate,
    reserve: async () => {
      const reservation = await gate.reserve();
      reservations.push({ worker, kind: reservation.kind });
      return reservation;
    },
  };
}

interface Settle {
  worker: string;
  op: 'complete' | 'fail';
  jobId: string;
  retryCount: number;
  affected: number;
}
/** Every complete() and fail() of the e-mail loops, from both instances, in order. */
const settles: Settle[] = [];

/** The instance's pg-boss, recording what each settle by attempt changed. */
function recordingBoss(boss: PgBoss, worker: string): EmailWorkerBoss {
  const record = (op: Settle['op'], attempt: JobAttempt, affected: number): void => {
    settles.push({ worker, op, jobId: attempt.id, retryCount: attempt.retryCount, affected });
  };
  return {
    complete: async (name: string, job: JobAttempt, data?: object | null, options?: object) => {
      const result = await boss.complete(name, job, data, options);
      record('complete', job, result.affected);
      return result;
    },
    fail: async (name: string, job: JobAttempt, data?: unknown, options?: object) => {
      const result = await boss.fail(name, job, data, options);
      record('fail', job, result.affected);
      return result;
    },
    send: boss.send.bind(boss),
  };
}

/** One gate and one e-mail worker (three loops) per instance, all on this budget. */
function startEmailWorkers(rate: EmailRateConfig, jobExpireSeconds = 30): void {
  const budget = emailRateBudget(rate);
  for (const instance of instances) {
    const gate = observed(
      emailRateGate({ pool: instance.pool, boss: instance.boss, budget, logger }),
      instance.name,
    );
    gates.push(gate);
    emailWorkers.push(
      startEmailWorker({
        boss: recordingBoss(instance.boss, instance.name),
        pool: instance.pool,
        gate,
        processor: instance.processor,
        config: {
          concurrency: 3,
          jobExpireSeconds,
          cooldownMinutes: COOLDOWN_MINUTES,
          pollingIntervalSeconds: 0.1,
          // Short, so a loop that waits on a cooldown sees it shortened quickly.
          maxWaitSeconds: 1,
        },
        logger,
      }),
    );
  }
}

/** Stops every loop; resolves once their running jobs are settled. */
async function stopEmailWorkers(): Promise<void> {
  await Promise.all(emailWorkers.splice(0).map((worker) => worker.stop()));
  gates = [];
}

// --- setup ------------------------------------------------------------------------------

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  appUrl = database.roles.appUrl;

  pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test-api', logger });
  admin = new pg.Pool({ connectionString: database.url, max: 2 });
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
  const sender = await pool.query<{ id: string }>(
    `INSERT INTO email_senders (address, credential_ref) VALUES ('govpay@avisa.gov.st', 'SMTP_GOVPAY')
     RETURNING id`,
  );
  const system = await pool.query<{ id: string }>(
    `INSERT INTO systems (name, display_name, institution_id, email_sender_override_id)
     VALUES ('govpay', 'GovPay', 'inst-financas', $1) RETURNING id`,
    [sender.rows[0]?.id],
  );
  const systemId = system.rows[0]?.id ?? '';
  // An access code: its e-mails are high priority.
  const template = await pool.query<{ id: string }>(
    `INSERT INTO templates (system_id, key, high_priority) VALUES ($1, $2, true) RETURNING id`,
    [systemId, URGENT_TEMPLATE],
  );
  await pool.query(
    `INSERT INTO template_versions (template_id, system_id, version, variables, email_subject, email_text)
     VALUES ($1, $2, 1, '[{"name": "codigo"}]', 'Código de acesso', 'O seu código é {{codigo}}.')`,
    [template.rows[0]?.id, systemId],
  );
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
    queue: pgBossDeliveryQueue(apiQueue),
    suppressions: pgSuppressionLookup(pool),
    stateMachine: deliveryStateMachine({
      pool,
      events: deliveryEventBus(logger),
      metrics: deliveryMetrics(),
      logger,
    }),
    logger,
    contentRetentionDays: 90,
  });

  instances = await Promise.all([
    startInstance('avisa-test-worker-a'),
    startInstance('avisa-test-worker-b'),
  ]);
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await stopEmailWorkers();
  await Promise.all(instances.map((instance) => instance.runtime.stop().catch(() => undefined)));
  await apiQueue.stop().catch(() => undefined);
  await Promise.all([...instances.map((instance) => instance.pool.end()), pool.end(), admin.end()]);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  sends.length = 0;
  reservations.length = 0;
  settles.length = 0;
  scripts.clear();
  holds.clear();
  await instances[0]?.boss.deleteAllJobs(QUEUE);
  await pool.query('DELETE FROM email_send_slots');
  await pool.query('UPDATE email_rate_buckets SET cooldown_until = NULL');
});

afterEach(async () => {
  await stopEmailWorkers();
});

// --- helpers ----------------------------------------------------------------------------

let nextRecipient = 0;

/** Accepts one e-mail notification; returns its delivery id. */
async function submitEmail(
  options: { urgent?: boolean; script?: HandlerResult[]; hold?: Promise<void> } = {},
): Promise<string> {
  nextRecipient += 1;
  const email = `pessoa-${String(nextRecipient)}@example.org`;
  if (options.script !== undefined) scripts.set(email, [...options.script]);
  if (options.hold !== undefined) holds.set(email, options.hold);
  const { notification } = await submitService.submit(
    principal,
    randomUUID(),
    options.urgent === true
      ? {
          channels: ['email'],
          recipient: { email },
          template: { key: URGENT_TEMPLATE },
          variables: { codigo: '482913' },
        }
      : {
          channels: ['email'],
          recipient: { email },
          text: { emailSubject: 'Pagamento recebido', emailText: 'O seu pagamento foi recebido.' },
        },
  );
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM deliveries WHERE notification_id = $1 AND channel = 'email'`,
    [notification.id],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('no e-mail delivery');
  return id;
}

async function submitEmails(count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) ids.push(await submitEmail());
  return ids;
}

interface DeliveryRow {
  id: string;
  status: string;
  attempts: number;
}

async function deliveries(ids: readonly string[]): Promise<DeliveryRow[]> {
  const { rows } = await pool.query<DeliveryRow>(
    'SELECT id, status, attempts FROM deliveries WHERE id = ANY($1::uuid[])',
    [ids],
  );
  return rows;
}

interface JobRow {
  id: string;
  delivery_id: string;
  state: string;
  priority: number;
  retry_count: number;
  start_after: Date;
}

/** Every deliver-email job of these deliveries (a throttled one has a successor). */
async function jobs(ids: readonly string[]): Promise<JobRow[]> {
  const { rows } = await pool.query<JobRow>(
    `SELECT id, data->>'deliveryId' AS delivery_id, state, priority, retry_count, start_after
       FROM pgboss.job WHERE name = $1 AND data->>'deliveryId' = ANY($2::text[])
      ORDER BY created_on`,
    [QUEUE, ids],
  );
  return rows;
}

function countBy<T>(items: readonly T[], key: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) counts[key(item)] = (counts[key(item)] ?? 0) + 1;
  return counts;
}

/** Polls until check() returns a value (not undefined), or fails after timeoutMs. */
async function waitFor<T>(
  what: string,
  check: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitForSends(count: number, timeoutMs?: number): Promise<void> {
  await waitFor(
    `${String(count)} handler calls`,
    () => (sends.length >= count ? true : undefined),
    timeoutMs,
  );
}

/**
 * Waits until each instance's gate has answered `kind` at least `times` times since
 * `since` (an index into reservations).
 */
async function waitForBothRefused(
  kind: Reservation['kind'],
  since: number,
  times = 2,
): Promise<void> {
  await waitFor(`both workers to get '${kind}' from the gate`, () => {
    const answers = reservations.slice(since).filter((answer) => answer.kind === kind);
    const perWorker = countBy(answers, (answer) => answer.worker);
    return instances.every((instance) => (perWorker[instance.name] ?? 0) >= times)
      ? true
      : undefined;
  });
}

// --- tests ------------------------------------------------------------------------------

describe('e-mail rate limit: two worker instances share one hourly budget', () => {
  it('sends exactly the limit; the rest stay queued, unattempted, and nothing fails', async () => {
    const ids = await submitEmails(25);

    startEmailWorkers({ limitPerHour: 10, safetyMargin: 1, priorityReserve: 0 });
    await waitForSends(10, 10_000);
    // Both instances meet the full window, then everything stops: no send can slip in.
    await waitForBothRefused('wait', 0);
    await stopEmailWorkers();

    expect(sends).toHaveLength(10);
    expect(new Set(sends.map((send) => send.deliveryId)).size).toBe(10);

    const jobRows = await jobs(ids);
    expect(jobRows).toHaveLength(25);
    expect(countBy(jobRows, (job) => job.state)).toEqual({ completed: 10, created: 15 });

    const rows = await deliveries(ids);
    expect(countBy(rows, (row) => row.status)).toEqual({ sent: 10, queued: 15 });
    const sent = new Set(sends.map((send) => send.deliveryId));
    for (const row of rows) {
      expect(row.attempts).toBe(sent.has(row.id) ? 1 : 0);
      expect(row.status).toBe(sent.has(row.id) ? 'sent' : 'queued');
    }
    const waiting = jobRows.filter((job) => job.state === 'created');
    expect(waiting.every((job) => job.retry_count === 0)).toBe(true);
  });

  it('stops normal mail at the reserve, and still sends a high-priority e-mail', async () => {
    const normal = await submitEmails(10);

    startEmailWorkers({ limitPerHour: 10, safetyMargin: 1, priorityReserve: 0.2 });
    await waitForSends(8);
    // Both instances now find no job they may take: normal mail is held back.
    await waitForBothRefused('idle', reservations.length);
    expect(sends).toHaveLength(8);

    const urgent = await submitEmail({ urgent: true });
    await waitForSends(9);
    await stopEmailWorkers();

    expect(sends).toHaveLength(9);
    expect(sends[8]?.deliveryId).toBe(urgent);
    const normalJobs = await jobs(normal);
    expect(countBy(normalJobs, (job) => job.state)).toEqual({ completed: 8, created: 2 });
    expect((await deliveries([urgent]))[0]).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it('gives the last free slot to a high-priority e-mail queued behind normal ones', async () => {
    const rate = { limitPerHour: 10, safetyMargin: 1, priorityReserve: 0 };
    await submitEmails(9);
    startEmailWorkers(rate);
    await waitForSends(9);
    await stopEmailWorkers();

    // Queued while no worker runs: five normal e-mails first, then the urgent one.
    const normal = await submitEmails(5);
    const urgent = await submitEmail({ urgent: true });
    const restarted = reservations.length;
    startEmailWorkers(rate);
    await waitForSends(10);
    await waitForBothRefused('wait', restarted);
    await stopEmailWorkers();

    expect(sends).toHaveLength(10);
    expect(sends[9]?.deliveryId).toBe(urgent);
    expect(countBy(await jobs(normal), (job) => job.state)).toEqual({ created: 5 });
    expect(
      countBy(await deliveries(normal), (row) => `${row.status}/${String(row.attempts)}`),
    ).toEqual({ 'queued/0': 5 });
  });
});

describe('e-mail rate limit: the provider refuses for its own cap', () => {
  it('keeps the delivery queued, cools both instances down, and sends a successor later', async () => {
    startEmailWorkers({ limitPerHour: 10, safetyMargin: 1, priorityReserve: 0 });
    const urgent = await submitEmail({
      urgent: true,
      script: [{ outcome: 'throttled', errorCode: 'SMTP_RATE_LIMITED' }],
    });

    const [original, successor] = await waitFor('the throttled job and its successor', async () => {
      const rows = await jobs([urgent]);
      return rows.length === 2 && rows[0]?.state === 'completed' ? rows : undefined;
    });
    expect(sends).toHaveLength(1);
    expect((await deliveries([urgent]))[0]).toMatchObject({ status: 'queued', attempts: 0 });

    // No run spent, and the successor keeps the priority.
    expect(original).toMatchObject({ id: urgent, retry_count: 0, priority: 10 });
    expect(successor).toMatchObject({ state: 'created', retry_count: 0, priority: 10 });
    expect(successor?.id).not.toBe(urgent);

    // The cooldown is in the database, so every instance honours it.
    const { rows } = await pool.query<{ until: Date; now: Date }>(
      `SELECT cooldown_until AS until, clock_timestamp() AS now FROM email_rate_buckets WHERE bucket = 'smtp'`,
    );
    const cooling = rows[0];
    if (cooling === undefined) throw new Error('no cooldown recorded');
    const ahead = cooling.until.getTime() - cooling.now.getTime();
    expect(ahead).toBeGreaterThan(COOLDOWN_MINUTES * 60_000 - 60_000);
    expect(ahead).toBeLessThanOrEqual(COOLDOWN_MINUTES * 60_000);
    expect(
      Math.abs((successor?.start_after.getTime() ?? 0) - cooling.until.getTime()),
    ).toBeLessThan(1_000);

    // Neither instance sends during the cooldown.
    const others = await submitEmails(2);
    await waitForBothRefused('wait', reservations.length);
    expect(sends).toHaveLength(1);
    expect(countBy(await jobs(others), (job) => job.state)).toEqual({ created: 2 });

    // Once it ends (shortened here), the waiting e-mails go.
    await pool.query(
      `UPDATE email_rate_buckets SET cooldown_until = clock_timestamp() WHERE bucket = 'smtp'`,
    );
    await waitFor('the e-mails held by the cooldown to be sent', async () =>
      (await deliveries(others)).every((row) => row.status === 'sent') ? true : undefined,
    );

    // The successor carries the throttled delivery on when it is due (made due here).
    await admin.query('UPDATE pgboss.job SET start_after = now() WHERE id = $1', [successor?.id]);
    await waitFor('the throttled delivery to be sent', async () => {
      const [row] = await deliveries([urgent]);
      return row?.status === 'sent' ? row : undefined;
    });
    expect((await deliveries([urgent]))[0]).toMatchObject({ status: 'sent', attempts: 1 });
    expect(sends.filter((send) => send.deliveryId === urgent)).toHaveLength(2);
  });
});

describe('e-mail rate limit: a run that outlives its expiry', () => {
  it('is retried after its expiry, and its late settle leaves the re-fetched attempt alone', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const id = await submitEmail({ hold: held });
      // The e-mail job of that delivery, by its own id (looked up, not assumed).
      const [queued] = await jobs([id]);
      if (queued === undefined) throw new Error('the e-mail job was not enqueued');
      const jobId = queued.id;
      // Expires after 3 s; pg-boss's supervisor (every second here) then retries it.
      const expiring = await admin.query(
        'UPDATE pgboss.job SET expire_seconds = 3 WHERE name = $1 AND id = $2',
        [QUEUE, jobId],
      );
      expect(expiring.rowCount).toBe(1);

      startEmailWorkers({ limitPerHour: 10, safetyMargin: 1, priorityReserve: 0 }, 3);
      await waitForSends(1);
      const first = sends[0]?.worker;

      // Expired, retried, and taken again (by any loop) while the first run still holds on.
      let seen: JobRow | undefined;
      try {
        await waitFor('the expired job to be re-fetched', async () => {
          [seen] = await jobs([id]);
          if (seen === undefined) return undefined;
          return seen.retry_count >= 2 || (seen.retry_count >= 1 && seen.state === 'active')
            ? seen
            : undefined;
        });
      } catch (error) {
        throw new Error(
          `${(error as Error).message}; last seen: ${JSON.stringify(seen)}; settles: ${JSON.stringify(settles)}`,
          { cause: error },
        );
      }
      expect(settles.some((settle) => settle.retryCount === 0)).toBe(false);

      // The first run finally returns: it sent, so its loop completes its own attempt,
      // which pg-boss has already moved on from.
      release();
      const late = await waitFor('the first run to settle', () =>
        settles.find((settle) => settle.jobId === jobId && settle.retryCount === 0),
      );
      expect(late).toMatchObject({ worker: first, op: 'complete', affected: 0 });

      // The retry carries the delivery on: it finds it sent and completes, sending nothing.
      const [done] = await waitFor('the retried attempt to complete', async () => {
        const rows = await jobs([id]);
        return rows[0]?.state === 'completed' ? rows : undefined;
      });
      expect(done?.retry_count).toBeGreaterThanOrEqual(1);
      const completedBy = settles.filter(
        (settle) => settle.jobId === jobId && settle.op === 'complete' && settle.affected === 1,
      );
      expect(completedBy).toHaveLength(1);
      expect(completedBy[0]?.retryCount).toBe(done?.retry_count);
      await stopEmailWorkers();

      expect(sends.filter((send) => send.deliveryId === id)).toHaveLength(1);
      expect((await deliveries([id]))[0]).toMatchObject({ status: 'sent', attempts: 1 });
    } finally {
      // Never leave a run held: stop() would wait for it for ever.
      release();
    }
  }, 120_000);
});

describe('e-mail rate limit: metrics', () => {
  it('serves GET /health/email-rate from the worker health server', async () => {
    startEmailWorkers({ limitPerHour: 10, safetyMargin: 1, priorityReserve: 0.2 });
    await submitEmails(2);
    await waitForSends(2);
    const [gate] = gates;
    if (gate === undefined) throw new Error('no gate');

    const health: HttpServer = workerHealthServer({
      logger,
      readiness: [],
      isShuttingDown: () => false,
      emailRate: () => gate.status(),
    });
    health.listen(0, '127.0.0.1');
    await once(health, 'listening');
    const url = `http://127.0.0.1:${String((health.address() as AddressInfo).port)}/health/email-rate`;
    try {
      const response = await fetch(url);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(await response.json()).toEqual({
        used: 2,
        effective: 10,
        normalCap: 8,
        secondsToNextSlot: 0,
        coolingDownUntil: null,
        waiting: expect.any(Number) as unknown,
      });

      const until = await gate.cooldown(COOLDOWN_MINUTES);
      const cooling = await fetch(url);
      expect(cooling.status).toBe(200);
      const coolingStatus = (await cooling.json()) as { secondsToNextSlot: number };
      expect(coolingStatus).toMatchObject({ coolingDownUntil: until.toISOString() });
      // The cooldown, not the window, says when the next e-mail may go.
      expect(coolingStatus.secondsToNextSlot).toBeGreaterThan(COOLDOWN_MINUTES * 60 - 30);
    } finally {
      health.close();
    }
  });
});
