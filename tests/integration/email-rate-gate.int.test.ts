/**
 * The hourly e-mail rate gate (T3.2) against a real PostgreSQL set up like production
 * (everything at run time as avisa_app) and real pg-boss instances: the sliding window of
 * send slots, the priority reserve, the cooldown, and two gates on two pools sharing one
 * budget.
 *
 * Deliveries are real (accepted by the notification service), but their jobs are sent here
 * with boss.send, so each test controls their priority and order.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import { HIGH_PRIORITY, NORMAL_PRIORITY } from '../../src/channels/email/rate-budget.js';
import type { EmailRateBudget } from '../../src/channels/email/rate-budget.js';
import {
  emailRateGate,
  type EmailRateGate,
  type Reservation,
} from '../../src/channels/email/rate-gate.js';
import { createPool } from '../../src/db/pool.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import { deliveryStateMachine } from '../../src/modules/deliveries/state-machine.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import { notificationService } from '../../src/modules/notifications/service.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import { pgSuppressionLookup } from '../../src/modules/suppressions/repository.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import {
  DELIVERY_QUEUES,
  type DeliveryJob,
  type DeliveryQueue,
} from '../../src/queue/delivery-queue.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const BUDGET: EmailRateBudget = { effective: 3, normalCap: 2 };
const NO_RESERVE: EmailRateBudget = { effective: 3, normalCap: 3 };

const logs = captureLogs();
const { logger } = logs;
let database: TestDatabase;
/** avisa_app, as the workers connect. */
let pool: pg.Pool;
/** A second instance: its own pool and its own pg-boss. */
let otherPool: pg.Pool;
/** The superuser: only to back-date slots, which avisa_app may not update. */
let admin: pg.Pool;
let runtime: QueueRuntime;
let otherRuntime: QueueRuntime;
let boss: PgBoss;
let otherBoss: PgBoss;
let principal: SystemPrincipal;
let submitService: ReturnType<typeof notificationService>;

/** Jobs the notification service asked for; the tests send them themselves. */
const enqueued: DeliveryJob[] = [];
const recordingQueue: DeliveryQueue = {
  enqueue: (_client, jobs) => {
    enqueued.push(...jobs);
    return Promise.resolve();
  },
};

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  const appUrl = database.roles.appUrl;

  pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test-gate-a', logger });
  otherPool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test-gate-b', logger });
  admin = new pg.Pool({ connectionString: database.url, max: 2 });
  // Supervised with a short monitor interval, so getQueueStats() catches up quickly.
  runtime = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: 'avisa-test-gate-a-queue',
    logger,
    boss: { supervise: true, superviseIntervalSeconds: 1, monitorIntervalSeconds: 1 },
  });
  otherRuntime = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: 'avisa-test-gate-b-queue',
    logger,
  });
  runtime.start();
  otherRuntime.start();
  [boss, otherBoss] = await Promise.all([runtime.started(), otherRuntime.started()]);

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
  principal = {
    kind: 'system',
    systemId: system.rows[0]?.id ?? '',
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
    queue: recordingQueue,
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
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await Promise.all([
    runtime.stop().catch(() => undefined),
    otherRuntime.stop().catch(() => undefined),
  ]);
  await Promise.all([pool.end(), otherPool.end(), admin.end()]);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  await boss.deleteAllJobs(DELIVERY_QUEUES.email);
  await pool.query('DELETE FROM email_send_slots');
  await pool.query('UPDATE email_rate_buckets SET cooldown_until = NULL');
});

// --- helpers -------------------------------------------------------------------------

function gate(budget: EmailRateBudget = BUDGET, on: 'a' | 'b' = 'a'): EmailRateGate {
  return on === 'a'
    ? emailRateGate({ pool, boss, budget, logger })
    : emailRateGate({ pool: otherPool, boss: otherBoss, budget, logger });
}

/** A real e-mail delivery, without its job. */
async function newDelivery(): Promise<DeliveryJob> {
  enqueued.length = 0;
  await submitService.submit(principal, randomUUID(), {
    channels: ['email'],
    recipient: { email: 'joana@example.org' },
    text: { emailSubject: 'Pagamento recebido', emailText: 'O seu pagamento foi recebido.' },
  });
  const job = enqueued[0];
  if (job === undefined) throw new Error('the notification service enqueued no job');
  return job;
}

/** A real delivery and its deliver-email job; returns the delivery (and job) id. */
async function enqueueEmail(priority = NORMAL_PRIORITY): Promise<string> {
  const job = await newDelivery();
  const id = await boss.send(DELIVERY_QUEUES.email, job, { id: job.deliveryId, priority });
  if (id === null) throw new Error('pg-boss did not enqueue the job');
  return id;
}

/** Slots taken by hand, all for one real delivery. */
async function takeSlots(count: number): Promise<void> {
  const delivery = await newDelivery();
  for (let i = 0; i < count; i += 1) {
    await pool.query(
      `INSERT INTO email_send_slots (bucket, delivery_id, job_id) VALUES ('smtp', $1, $2)`,
      [delivery.deliveryId, randomUUID()],
    );
  }
}

async function slotRows(): Promise<{ id: string; delivery_id: string }[]> {
  const { rows } = await pool.query<{ id: string; delivery_id: string }>(
    'SELECT id::text, delivery_id FROM email_send_slots ORDER BY id',
  );
  return rows;
}

async function jobState(id: string): Promise<string | undefined> {
  const [job] = await boss.findJobs(DELIVERY_QUEUES.email, { id });
  return job?.state;
}

async function oldestSlotPlusHour(): Promise<Date> {
  const { rows } = await pool.query<{ at: Date }>(
    `SELECT min(taken_at) + interval '1 hour' AS at FROM email_send_slots`,
  );
  const at = rows[0]?.at;
  if (at === undefined) throw new Error('no slot');
  return at;
}

function expectJob(reservation: Reservation, id: string): string {
  expect(reservation.kind).toBe('job');
  if (reservation.kind !== 'job') throw new Error('not a job');
  expect(reservation.job.id).toBe(id);
  expect(reservation.job.data.deliveryId).toBe(id);
  return reservation.slotId;
}

function expectWait(reservation: Reservation): Date {
  expect(reservation.kind).toBe('wait');
  if (reservation.kind !== 'wait') throw new Error('not a wait');
  return reservation.until;
}

// --- tests ---------------------------------------------------------------------------

describe('email rate gate: the sliding window', () => {
  it('lets normal mail use the normal share, keeps the rest for high priority, then waits', async () => {
    const normal = [await enqueueEmail(), await enqueueEmail(), await enqueueEmail()];
    const gateA = gate();

    expectJob(await gateA.reserve(), normal[0] ?? '');
    expectJob(await gateA.reserve(), normal[1] ?? '');
    // The normal share is used up: the third normal job is not taken.
    expect(await gateA.reserve()).toEqual({ kind: 'idle' });
    expect(await jobState(normal[2] ?? '')).toBe('created');

    const high = await enqueueEmail(HIGH_PRIORITY);
    expectJob(await gateA.reserve(), high);

    const until = expectWait(await gateA.reserve());
    expect(Math.abs(until.getTime() - (await oldestSlotPlusHour()).getTime())).toBeLessThan(1000);
    expect(await jobState(normal[2] ?? '')).toBe('created');

    const slots = await slotRows();
    expect(slots.map((slot) => slot.delivery_id)).toEqual([normal[0], normal[1], high]);
  });

  it('gives a released slot back', async () => {
    const jobs = [await enqueueEmail(), await enqueueEmail(), await enqueueEmail()];
    const next = await enqueueEmail();
    const gateA = gate(NO_RESERVE);
    const slotIds = [
      expectJob(await gateA.reserve(), jobs[0] ?? ''),
      expectJob(await gateA.reserve(), jobs[1] ?? ''),
      expectJob(await gateA.reserve(), jobs[2] ?? ''),
    ];
    expectWait(await gateA.reserve());

    await gateA.release(slotIds[1] ?? '');

    expectJob(await gateA.reserve(), next);
    expect((await slotRows()).map((slot) => slot.delivery_id)).toEqual([jobs[0], jobs[2], next]);
  });

  it('no longer counts slots older than an hour, and deletes them', async () => {
    await takeSlots(3);
    await admin.query(`UPDATE email_send_slots SET taken_at = taken_at - interval '61 minutes'`);
    const job = await enqueueEmail();
    const gateA = gate();

    expect((await gateA.status()).used).toBe(0);
    expectJob(await gateA.reserve(), job);

    expect((await slotRows()).map((slot) => slot.delivery_id)).toEqual([job]);
  });

  it('answers idle and takes no slot when no job is ready', async () => {
    expect(await gate().reserve()).toEqual({ kind: 'idle' });
    expect(await slotRows()).toEqual([]);
  });

  it('waits without fetching when the window is already over budget', async () => {
    await takeSlots(5);
    const job = await enqueueEmail(HIGH_PRIORITY);

    const until = expectWait(await gate().reserve());

    expect(Math.abs(until.getTime() - (await oldestSlotPlusHour()).getTime())).toBeLessThan(1000);
    expect(await jobState(job)).toBe('created');
    expect(await slotRows()).toHaveLength(5);
  });

  it('never lets two gates on two pools exceed the budget together', async () => {
    const jobs: string[] = [];
    for (let i = 0; i < 5; i += 1) jobs.push(await enqueueEmail());
    const gateA = gate(NO_RESERVE, 'a');
    const gateB = gate(NO_RESERVE, 'b');

    const results = await Promise.all(
      Array.from({ length: 10 }, () => [gateA.reserve(), gateB.reserve()]).flat(),
    );

    const taken = results.filter((result) => result.kind === 'job');
    expect(taken).toHaveLength(3);
    expect(results.filter((result) => result.kind === 'wait')).toHaveLength(17);
    expect(await slotRows()).toHaveLength(3);
    const states = await Promise.all(jobs.map(jobState));
    expect(states.filter((state) => state === 'active')).toHaveLength(3);
    expect(states.filter((state) => state === 'created')).toHaveLength(2);
  });
});

describe('email rate gate: a job that cannot take a slot', () => {
  it.each([
    ['whose delivery does not exist', randomUUID()],
    ['whose delivery id is not a UUID', 'not-a-uuid'],
  ])('fails a job %s and goes on with the next one', async (_case, deliveryId) => {
    // A retry waits, as the queue's back-off makes it in production.
    const bad = await boss.send(
      DELIVERY_QUEUES.email,
      { deliveryId, notificationId: randomUUID(), channel: 'email' },
      { retryDelay: 60 },
    );
    if (bad === null) throw new Error('pg-boss did not enqueue the job');
    const good = await enqueueEmail();
    const gateA = gate();

    expect(await gateA.reserve()).toEqual({ kind: 'idle' });
    expect(['retry', 'failed']).toContain(await jobState(bad));
    expect(await slotRows()).toEqual([]);

    expectJob(await gateA.reserve(), good);
    expect((await slotRows()).map((slot) => slot.delivery_id)).toEqual([good]);
    const alert = logs.lines().find((line) => line.alert === 'email-gate' && line.jobId === bad);
    expect(alert).toMatchObject({ level: 'error', pgCode: expect.any(String) as unknown });
  });
});

describe('email rate gate: cooldown', () => {
  it('never shortens a cooldown, and waits until it ends', async () => {
    const job = await enqueueEmail(HIGH_PRIORITY);
    const gateA = gate();
    const before = Date.now();

    const end = await gateA.cooldown(15);
    expect(end.getTime()).toBeGreaterThanOrEqual(before + 15 * 60_000 - 5_000);
    expect(end.getTime()).toBeLessThanOrEqual(Date.now() + 15 * 60_000 + 5_000);
    expect(await gateA.cooldown(5)).toEqual(end);

    expect(await gateA.reserve()).toEqual({ kind: 'wait', until: end });
    // Another instance honours it too.
    expect(await gate(BUDGET, 'b').reserve()).toEqual({ kind: 'wait', until: end });
    expect(await jobState(job)).toBe('created');
    expect(await slotRows()).toEqual([]);
    expect((await gateA.status()).coolingDownUntil).toEqual(end);
  });

  it('lengthens a cooldown', async () => {
    const gateA = gate();
    const short = await gateA.cooldown(5);
    const long = await gateA.cooldown(15);
    expect(long.getTime() - short.getTime()).toBeGreaterThan(9 * 60_000);
  });
});

describe('email rate gate: status', () => {
  it('reports the slots used and when the next one comes free', async () => {
    const gateA = gate();
    await takeSlots(2);
    expect(await gateA.status()).toEqual({
      used: 2,
      effective: 3,
      normalCap: 2,
      secondsToNextSlot: 0,
      coolingDownUntil: null,
      waiting: expect.any(Number) as unknown,
    });

    await takeSlots(1);
    const status = await gateA.status();
    expect(status.used).toBe(3);
    expect(status.secondsToNextSlot).toBeGreaterThan(3590);
    expect(status.secondsToNextSlot).toBeLessThanOrEqual(3600);
  });

  it('reports the cooldown when it ends after the window frees a slot', async () => {
    const gateA = gate();
    await takeSlots(1);
    await gateA.cooldown(15);
    const cooling = await gateA.status();
    expect(cooling.secondsToNextSlot).toBeGreaterThan(15 * 60 - 10);
    expect(cooling.secondsToNextSlot).toBeLessThanOrEqual(15 * 60);

    // A full window that frees a slot only in an hour outlasts the cooldown.
    await takeSlots(2);
    const full = await gateA.status();
    expect(full.secondsToNextSlot).toBeGreaterThan(3590);
    expect(full.secondsToNextSlot).toBeLessThanOrEqual(3600);
  });

  it('reports the ready jobs waiting in the queue', async () => {
    await enqueueEmail();
    await enqueueEmail(HIGH_PRIORITY);
    const gateA = gate();
    // pg-boss caches the counts; the monitor refreshes them every second here.
    const deadline = Date.now() + 20_000;
    let waiting = -1;
    while (Date.now() < deadline) {
      waiting = (await gateA.status()).waiting;
      if (waiting === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(waiting).toBe(2);
  });
});
