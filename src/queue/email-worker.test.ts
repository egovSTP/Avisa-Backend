import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { getEventListeners, getMaxListeners, setMaxListeners } from 'node:events';
import type pg from 'pg';
import type { JobWithMetadata } from 'pg-boss';
import type { EmailRateGate, Reservation } from '../channels/email/rate-gate.js';
import type { Logger } from '../logging/logger.js';
import {
  DeliveryRetryError,
  DeliveryThrottledError,
  type DeliveryJobRun,
  type DeliveryProcessor,
  type RunOutcome,
} from '../modules/deliveries/processor.js';
import { DELIVERY_QUEUES, type DeliveryJob } from './delivery-queue.js';
import {
  startEmailWorker,
  type EmailWorker,
  type EmailWorkerBoss,
  type EmailWorkerConfig,
} from './email-worker.js';

const QUEUE = DELIVERY_QUEUES.email;
const NOW = new Date('2026-12-14T10:00:00Z');
const CONFIG: EmailWorkerConfig = { concurrency: 1, jobExpireSeconds: 60, cooldownMinutes: 15 };

function emailJob(overrides: Partial<JobWithMetadata<DeliveryJob>> = {}) {
  return {
    id: 'job-1',
    data: { deliveryId: 'delivery-1', notificationId: 'notification-1', channel: 'email' },
    retryCount: 2,
    retryLimit: 5,
    priority: 10,
    ...overrides,
  } as JobWithMetadata<DeliveryJob>;
}

/** A gate that answers reserve() from a script, then 'idle' for ever. */
function scriptedGate(script: (Reservation | Error)[]) {
  const reserveTimes: number[] = [];
  const coolingUntil = new Date(NOW.getTime() + 15 * 60_000);
  const gate = {
    reserve: jest.fn(() => {
      reserveTimes.push(Date.now());
      const next = script.shift() ?? { kind: 'idle' };
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    }),
    release: jest.fn<(slotId: string) => Promise<void>>(() => Promise.resolve()),
    cooldown: jest.fn<(minutes: number) => Promise<Date>>(() => Promise.resolve(coolingUntil)),
    status: jest.fn(),
  };
  return { gate, reserveTimes, coolingUntil };
}

/** A pg-boss stand-in: records every call, and runs a statement on the `db` it is given. */
function fakeBoss() {
  const boss = {
    complete: jest.fn<
      (name: string, job: unknown, data?: unknown, options?: { db?: Db }) => Promise<Settled>
    >(async (...args) => {
      await args[3]?.db?.executeSql('-- complete');
      return { jobs: [], requested: 1, affected: 1 };
    }),
    fail: jest.fn<(name: string, job: unknown, data?: unknown) => Promise<Settled>>(() =>
      Promise.resolve({ jobs: [], requested: 1, affected: 1 }),
    ),
    send: jest.fn<(name: string, data: unknown, options?: SendOptions) => Promise<string>>(
      async (...args) => {
        await args[2]?.db?.executeSql('-- send');
        return 'successor-id';
      },
    ),
  };
  return { boss };
}

interface Settled {
  jobs: string[];
  requested: number;
  affected: number;
}

interface SendOptions {
  db?: Db;
  priority?: number;
  startAfter?: Date;
  id?: string;
}

interface Db {
  executeSql(text: string, values?: unknown[]): Promise<unknown>;
}

/** A pool whose one client records its statements. */
function fakePool() {
  const statements: string[] = [];
  const client = {
    query: jest.fn((text: string) => {
      statements.push(text);
      return Promise.resolve({ rows: [] });
    }),
    release: jest.fn(),
  };
  const pool = { connect: jest.fn(() => Promise.resolve(client)) };
  return { pool, statements };
}

function fakeLogger() {
  return {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  };
}

type ProcessImpl = (job: DeliveryJobRun) => Promise<RunOutcome>;

function fakeProcessor(impl: ProcessImpl) {
  return { process: jest.fn(impl), processDeadLetter: jest.fn() };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface Setup {
  script: (Reservation | Error)[];
  process?: ProcessImpl;
  config?: Partial<EmailWorkerConfig>;
}

let worker: EmailWorker | undefined;

function start({ script, process, config }: Setup) {
  const gate = scriptedGate(script);
  const boss = fakeBoss();
  const pool = fakePool();
  const logger = fakeLogger();
  const processor = fakeProcessor(process ?? (() => Promise.resolve('sent')));
  worker = startEmailWorker({
    boss: boss.boss as unknown as EmailWorkerBoss,
    pool: pool.pool as unknown as pg.Pool,
    gate: gate.gate as unknown as EmailRateGate,
    processor: processor as unknown as DeliveryProcessor,
    config: { ...CONFIG, ...config },
    logger: logger as unknown as Logger,
  });
  return { ...gate, ...boss, ...pool, logger, processor, worker };
}

const job = (overrides?: Partial<JobWithMetadata<DeliveryJob>>): Reservation => ({
  kind: 'job',
  job: emailJob(overrides),
  slotId: 'slot-1',
});

/** Lets the loop run everything that is not waiting on a timer. */
const settle = () => jest.advanceTimersByTimeAsync(0);

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
});

afterEach(async () => {
  await worker?.stop();
  worker = undefined;
  expect(jest.getTimerCount()).toBe(0);
  jest.useRealTimers();
});

describe('startEmailWorker: a job', () => {
  it('completes the attempt it fetched and keeps the slot of a run that reached SMTP', async () => {
    const t = start({
      script: [job()],
      process: (run) => {
        run.onProviderCall?.();
        return Promise.resolve('sent');
      },
    });
    await settle();

    expect(t.processor.process).toHaveBeenCalledTimes(1);
    const run = t.processor.process.mock.calls[0]?.[0];
    expect(run).toMatchObject({
      id: 'job-1',
      data: emailJob().data,
      retryCount: 2,
      retryLimit: 5,
    });
    expect(run?.signal.aborted).toBe(false);
    expect(t.boss.complete).toHaveBeenCalledWith(QUEUE, { id: 'job-1', retryCount: 2 });
    expect(t.boss.fail).not.toHaveBeenCalled();
    expect(t.gate.release).not.toHaveBeenCalled();
  });

  it('fails a run that throws DeliveryRetryError, keeping the slot once SMTP was called', async () => {
    const t = start({
      script: [job()],
      process: (run) => {
        run.onProviderCall?.();
        return Promise.reject(new DeliveryRetryError('SMTP_TIMEOUT'));
      },
    });
    await settle();

    expect(t.boss.fail).toHaveBeenCalledWith(
      QUEUE,
      { id: 'job-1', retryCount: 2 },
      { errorCode: 'SMTP_TIMEOUT' },
    );
    expect(t.boss.complete).not.toHaveBeenCalled();
    expect(t.gate.release).not.toHaveBeenCalled();
  });

  it('gives the slot back when the run never called the provider', async () => {
    const t = start({ script: [job()], process: () => Promise.resolve('skipped') });
    await settle();

    expect(t.boss.complete).toHaveBeenCalledWith(QUEUE, { id: 'job-1', retryCount: 2 });
    expect(t.gate.release).toHaveBeenCalledWith('slot-1');
  });

  it('gives the slot back when a run fails before the provider (a busy delivery)', async () => {
    const t = start({
      script: [job()],
      process: () => Promise.reject(new Error('delivery delivery-1 is being handled')),
    });
    await settle();

    expect(t.boss.fail).toHaveBeenCalledWith(
      QUEUE,
      { id: 'job-1', retryCount: 2 },
      { errorCode: 'Error' },
    );
    expect(t.gate.release).toHaveBeenCalledWith('slot-1');
  });

  it('on a throttle, cools the gate down and replaces the job in one transaction, never failing it', async () => {
    const t = start({
      script: [job()],
      process: (run) => {
        run.onProviderCall?.();
        return Promise.reject(new DeliveryThrottledError('SMTP_RATE_LIMITED'));
      },
    });
    await settle();

    expect(t.gate.cooldown).toHaveBeenCalledWith(15);
    expect(t.boss.send).toHaveBeenCalledWith(QUEUE, emailJob().data, {
      priority: 10,
      startAfter: t.coolingUntil,
      db: expect.anything(),
    });
    const sendOptions = t.boss.send.mock.calls[0]?.[2];
    expect(sendOptions).not.toHaveProperty('id');
    expect(t.boss.complete).toHaveBeenCalledWith(QUEUE, { id: 'job-1', retryCount: 2 }, null, {
      db: expect.anything(),
    });
    expect(t.statements).toEqual(['BEGIN', '-- complete', '-- send', 'COMMIT']);
    expect(t.boss.fail).not.toHaveBeenCalled();
    expect(t.gate.release).not.toHaveBeenCalled();
    expect(t.logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        alert: 'smtp-rate-limit',
        deliveryId: 'delivery-1',
        errorCode: 'SMTP_RATE_LIMITED',
        coolingDownUntil: t.coolingUntil.toISOString(),
      }),
    );
  });

  it('on a throttle whose attempt has lapsed, sends no successor', async () => {
    const t = start({
      script: [job()],
      process: (run) => {
        run.onProviderCall?.();
        return Promise.reject(new DeliveryThrottledError('SMTP_RATE_LIMITED'));
      },
    });
    t.boss.complete.mockImplementationOnce(() =>
      Promise.resolve({ jobs: [], requested: 1, affected: 0 }),
    );
    await settle();

    expect(t.statements).toEqual(['BEGIN', 'ROLLBACK']);
    expect(t.boss.send).not.toHaveBeenCalled();
    expect(t.boss.fail).not.toHaveBeenCalled();
  });

  it('fails the job when complete throws, as work() did', async () => {
    const t = start({ script: [job()] });
    t.boss.complete.mockImplementationOnce(() => Promise.reject(new Error('connection lost')));
    await settle();

    expect(t.boss.fail).toHaveBeenCalledWith(
      QUEUE,
      { id: 'job-1', retryCount: 2 },
      { errorCode: 'SETTLE_ERROR' },
    );
    expect(t.logger.error).toHaveBeenCalled();
  });

  it('keeps running when fail and release throw', async () => {
    const t = start({
      script: [job()],
      process: () => Promise.reject(new DeliveryRetryError('SMTP_TIMEOUT')),
    });
    t.boss.fail.mockImplementationOnce(() => Promise.reject(new Error('connection lost')));
    t.gate.release.mockImplementationOnce(() => Promise.reject(new Error('connection lost')));
    await settle();
    await jest.advanceTimersByTimeAsync(2_000);

    expect(t.logger.error).toHaveBeenCalledTimes(2);
    expect(t.gate.reserve.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('aborts a run that outlives jobExpireSeconds', async () => {
    let signal: AbortSignal | undefined;
    const t = start({
      script: [job()],
      process: (run) => {
        signal = run.signal;
        // Never settles on its own: only the abort ends it.
        return new Promise((_resolve, reject) => {
          run.signal.addEventListener('abort', () => {
            reject(new DeliveryRetryError('SMTP_ABORTED'));
          });
        });
      },
    });
    await settle();
    await jest.advanceTimersByTimeAsync(59_999);
    expect(signal?.aborted).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(t.boss.fail).toHaveBeenCalledWith(
      QUEUE,
      { id: 'job-1', retryCount: 2 },
      { errorCode: 'SMTP_ABORTED' },
    );
  });
});

describe('startEmailWorker: waiting', () => {
  it('sleeps at most maxWaitSeconds when the window is full', async () => {
    const t = start({
      script: [{ kind: 'wait', until: new Date(NOW.getTime() + 10 * 60_000) }],
    });
    await settle();
    expect(t.reserveTimes).toEqual([NOW.getTime()]);

    await jest.advanceTimersByTimeAsync(29_999);
    expect(t.reserveTimes).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(t.reserveTimes).toEqual([NOW.getTime(), NOW.getTime() + 30_000]);
  });

  it('sleeps until the window frees when that is sooner', async () => {
    const t = start({ script: [{ kind: 'wait', until: new Date(NOW.getTime() + 5_000) }] });
    await settle();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(t.reserveTimes).toEqual([NOW.getTime(), NOW.getTime() + 5_000]);
  });

  it('polls every pollingIntervalSeconds while idle', async () => {
    const t = start({ script: [] });
    await settle();
    await jest.advanceTimersByTimeAsync(4_000);
    expect(t.reserveTimes).toEqual([NOW.getTime(), NOW.getTime() + 2_000, NOW.getTime() + 4_000]);
  });

  it('logs a failed reservation once and keeps polling', async () => {
    const t = start({ script: [new Error('connection lost'), { kind: 'idle' }] });
    await settle();
    await jest.advanceTimersByTimeAsync(4_000);

    expect(t.reserveTimes.length).toBeGreaterThanOrEqual(3);
    expect(t.logger.error).toHaveBeenCalledTimes(1);
    expect(t.logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ alert: 'email-gate' }),
    );
  });

  it('runs `concurrency` loops', async () => {
    const t = start({ script: [], config: { concurrency: 3 } });
    await settle();
    expect(t.reserveTimes).toHaveLength(3);
  });

  it('leaves room on its stop signal for more than 10 loops running jobs', async () => {
    // Node warns (MaxListenersExceededWarning) once a signal has more listeners than its
    // maximum, and every running job listens on the worker's stop signal. Node 26 leaves an
    // AbortSignal unlimited (0); earlier releases capped it at 10, as this stand-in does.
    const created: AbortController[] = [];
    const RealAbortController = globalThis.AbortController;
    globalThis.AbortController = class extends RealAbortController {
      constructor() {
        super();
        setMaxListeners(10, this.signal);
        created.push(this);
      }
    };
    const finish = deferred<RunOutcome>();
    let t: ReturnType<typeof start>;
    try {
      t = start({
        script: Array.from({ length: 12 }, (_, i) => job({ id: `job-${String(i)}` })),
        process: () => finish.promise,
        config: { concurrency: 12 },
      });
    } finally {
      globalThis.AbortController = RealAbortController;
    }
    const stopSignal = created[0]?.signal;
    try {
      await settle();
      expect(t.processor.process).toHaveBeenCalledTimes(12);
      if (stopSignal === undefined) throw new Error('the worker made no AbortController');
      const max = getMaxListeners(stopSignal);
      expect(getEventListeners(stopSignal, 'abort')).toHaveLength(12);
      // 0 is unlimited; otherwise the running jobs must fit.
      expect(max === 0 || max >= 12).toBe(true);
    } finally {
      finish.resolve('sent');
      await t.worker.stop();
    }
  });
});

describe('startEmailWorker: stop()', () => {
  it('ends a 30 s wait at once', async () => {
    const t = start({
      script: [{ kind: 'wait', until: new Date(NOW.getTime() + 10 * 60_000) }],
    });
    await settle();
    await jest.advanceTimersByTimeAsync(1_000);

    const before = Date.now();
    await t.worker.stop();
    expect(Date.now() - before).toBeLessThan(100);
    expect(jest.getTimerCount()).toBe(0);
    expect(t.reserveTimes).toHaveLength(1);
  });

  it('waits for the running job to be completed, and aborts its signal', async () => {
    const finish = deferred<RunOutcome>();
    let signal: AbortSignal | undefined;
    const t = start({
      script: [job()],
      process: (run) => {
        signal = run.signal;
        run.onProviderCall?.();
        return finish.promise;
      },
    });
    await settle();

    let stopped = false;
    const stopping = t.worker.stop().then(() => {
      stopped = true;
    });
    await settle();
    expect(signal?.aborted).toBe(true);
    expect(stopped).toBe(false);
    expect(t.boss.complete).not.toHaveBeenCalled();

    finish.resolve('sent');
    await stopping;
    expect(t.boss.complete).toHaveBeenCalledWith(QUEUE, { id: 'job-1', retryCount: 2 });
    expect(t.gate.reserve).toHaveBeenCalledTimes(1);
  });

  it('does not start a job fetched while stopping', async () => {
    const reservation = deferred<Reservation>();
    const t = start({ script: [] });
    await settle();
    t.gate.reserve.mockImplementationOnce(() => reservation.promise);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(t.gate.reserve).toHaveBeenCalledTimes(2);

    const stopping = t.worker.stop();
    reservation.resolve(job());
    await stopping;

    expect(t.processor.process).not.toHaveBeenCalled();
    expect(t.boss.fail).toHaveBeenCalledWith(
      QUEUE,
      { id: 'job-1', retryCount: 2 },
      { errorCode: 'WORKER_STOPPING' },
    );
    expect(t.gate.release).toHaveBeenCalledWith('slot-1');
  });
});
