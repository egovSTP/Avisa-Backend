/**
 * The e-mail fetch loop (T3.2): the deliver-email queue's worker, in place of pg-boss
 * work(). Each loop asks the hourly rate gate for a slot, and only the gate fetches a job,
 * so a job is never taken while the window is full.
 *
 * What work() gave, done here:
 *   - the run's AbortSignal fires on stop() and after jobExpireSeconds. The SMTP handler
 *     does not listen to it: an SMTP run is bounded by nodemailer's connection, greeting
 *     and socket timeouts (SMTP_CONNECT_TIMEOUT_MS, SMTP_TIMEOUT_MS), and a run that
 *     outlives its expiry settles late against an attempt pg-boss has already moved on;
 *   - a run that returns completes its job; one that throws fails it, so pg-boss applies
 *     the queue's retry back-off and dead letter. Both pass the attempt ({ id, retryCount }),
 *     never a bare id: a late settle leaves a re-fetched attempt alone;
 *   - stop() starts no new reservation, ends the sleeps at once and waits for running jobs.
 *     Call it before boss.stop() and the pool close: settling needs both.
 * A process that dies mid-job is still covered by pg-boss's supervisor (expiry, retry,
 * dead letter).
 *
 * A run that never reached the provider gives its slot back. A run the provider refused
 * for its rate cap (DeliveryThrottledError) cools the gate down and does not spend a run:
 * its job is completed and replaced by a successor that starts when the cooldown ends, in
 * one transaction, so it never reaches the dead letter queue for a cap it did not cause.
 */
import { setMaxListeners } from 'node:events';
import type pg from 'pg';
import type { JobAttempt, JobWithMetadata, PgBoss } from 'pg-boss';
import type { EmailRateGate, Reservation } from '../channels/email/rate-gate.js';
import { withTransaction } from '../db/transaction.js';
import type { Logger } from '../logging/logger.js';
import {
  DeliveryRetryError,
  DeliveryThrottledError,
  type DeliveryProcessor,
} from '../modules/deliveries/processor.js';
import { DELIVERY_QUEUES, type DeliveryJob } from './delivery-queue.js';

export interface EmailWorkerConfig {
  concurrency: number;
  jobExpireSeconds: number;
  cooldownMinutes: number;
  pollingIntervalSeconds?: number; // default 2
  maxWaitSeconds?: number; // default 30
}

/** The pg-boss calls the loop needs; the real PgBoss satisfies it. */
export type EmailWorkerBoss = Pick<PgBoss, 'complete' | 'fail' | 'send'>;

export interface EmailWorker {
  stop(): Promise<void>;
}

const DEFAULT_POLLING_INTERVAL_SECONDS = 2;
const DEFAULT_MAX_WAIT_SECONDS = 30;
/**
 * Shortest wait on a full window. `until` comes from the database clock: if this process's
 * clock is ahead, it can look past already, and the loop must not spin on it.
 */
const MIN_WAIT_MS = 1_000;

/** Error codes the loop itself sets on a failed job. */
export const EMAIL_WORKER_ERRORS = {
  /** Fetched after stop() began: not started, as pg-boss does. */
  stopping: 'WORKER_STOPPING',
  /** The run returned but its job could not be completed. */
  settle: 'SETTLE_ERROR',
} as const;

/** complete() found the attempt no longer active: the throttle successor is not sent. */
class AttemptLapsedError extends Error {
  override readonly name = 'AttemptLapsedError';
}

function errorCodeOf(error: unknown): string {
  if (error instanceof DeliveryRetryError) return error.errorCode;
  return error instanceof Error ? error.name : 'UNKNOWN_ERROR';
}

export function startEmailWorker(deps: {
  boss: EmailWorkerBoss;
  pool: pg.Pool;
  gate: EmailRateGate;
  processor: DeliveryProcessor;
  config: EmailWorkerConfig;
  logger: Logger;
}): EmailWorker {
  const { boss, pool, gate, processor, config, logger } = deps;
  const queue = DELIVERY_QUEUES.email;
  if (!Number.isInteger(config.concurrency) || config.concurrency < 1) {
    throw new RangeError('the e-mail worker concurrency must be a positive whole number');
  }
  const pollingMs = (config.pollingIntervalSeconds ?? DEFAULT_POLLING_INTERVAL_SECONDS) * 1000;
  const maxWaitMs = (config.maxWaitSeconds ?? DEFAULT_MAX_WAIT_SECONDS) * 1000;
  const stopping = new AbortController();
  // Each loop listens on it at most once at a time (its sleep or its running job): more
  // than 10 loops must not print MaxListenersExceededWarning.
  setMaxListeners(config.concurrency + 1, stopping.signal);

  /** Resolves after `ms`, or at once when stop() is called. */
  function sleep(ms: number): Promise<void> {
    if (stopping.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        stopping.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      stopping.signal.addEventListener('abort', done, { once: true });
    });
  }

  async function fail(job: JobWithMetadata<DeliveryJob>, errorCode: string): Promise<void> {
    const attempt: JobAttempt = { id: job.id, retryCount: job.retryCount };
    try {
      await boss.fail(queue, attempt, { errorCode });
    } catch (error) {
      // Left active: pg-boss's supervisor expires it and retries it, or dead-letters it.
      logger.error('could not fail an e-mail job; it is left to expire', {
        alert: 'email-gate',
        queue,
        jobId: job.id,
        deliveryId: job.data.deliveryId,
        errorCode,
        error,
      });
    }
  }

  async function complete(job: JobWithMetadata<DeliveryJob>): Promise<void> {
    try {
      await boss.complete(queue, { id: job.id, retryCount: job.retryCount });
    } catch (error) {
      // As work() did: a job that cannot be completed is failed, and its next run finds
      // the delivery no longer queued.
      logger.error('could not complete an e-mail job; failing it', {
        alert: 'email-gate',
        queue,
        jobId: job.id,
        deliveryId: job.data.deliveryId,
        error,
      });
      await fail(job, EMAIL_WORKER_ERRORS.settle);
    }
  }

  /** Cools the gate down, then completes the job and sends its successor together. */
  async function reschedule(
    job: JobWithMetadata<DeliveryJob>,
    throttled: DeliveryThrottledError,
  ): Promise<void> {
    const { deliveryId } = job.data;
    let until: Date;
    try {
      until = await gate.cooldown(config.cooldownMinutes);
    } catch (error) {
      // The successor still waits; the other loops will meet the cap on their own.
      until = new Date(Date.now() + config.cooldownMinutes * 60_000);
      logger.error('could not record the e-mail cooldown', {
        alert: 'email-gate',
        queue,
        deliveryId,
        error,
      });
    }
    logger.warn('SMTP refused for its rate limit; e-mail cooling down', {
      alert: 'smtp-rate-limit',
      queue,
      deliveryId,
      errorCode: throttled.errorCode,
      coolingDownUntil: until.toISOString(),
    });

    try {
      await withTransaction(pool, async (client) => {
        const db = {
          executeSql: (text: string, values?: unknown[]) => client.query(text, values),
        };
        const completion = await boss.complete(
          queue,
          { id: job.id, retryCount: job.retryCount },
          null,
          { db },
        );
        if (completion.affected === 0) throw new AttemptLapsedError();
        const successor = await boss.send(queue, job.data, {
          priority: job.priority,
          startAfter: until,
          db,
        });
        if (successor === null) throw new Error('pg-boss did not enqueue the successor job');
      });
    } catch (error) {
      if (error instanceof AttemptLapsedError) {
        // Expired and retried meanwhile: that retry carries the delivery on.
        logger.warn('throttled e-mail job no longer held; no successor sent', {
          queue,
          jobId: job.id,
          deliveryId,
        });
        return;
      }
      // Never fail() it: a throttle must not spend a run. Left active, pg-boss's
      // supervisor expires and retries it.
      logger.error('could not reschedule a throttled e-mail job; it is left to expire', {
        alert: 'email-gate',
        queue,
        jobId: job.id,
        deliveryId,
        error,
      });
    }
  }

  async function runJob(job: JobWithMetadata<DeliveryJob>, slotId: string): Promise<void> {
    // An object, not a let: TypeScript does not see the callback set it.
    const reached = { provider: false };
    try {
      if (stopping.signal.aborted) {
        await fail(job, EMAIL_WORKER_ERRORS.stopping);
        return;
      }

      const run = new AbortController();
      const abortRun = (): void => {
        run.abort();
      };
      const expiry = setTimeout(abortRun, config.jobExpireSeconds * 1000);
      stopping.signal.addEventListener('abort', abortRun, { once: true });
      let outcome: { ok: true } | { ok: false; error: unknown };
      try {
        await processor.process({
          id: job.id,
          data: job.data,
          retryCount: job.retryCount,
          retryLimit: job.retryLimit,
          signal: run.signal,
          onProviderCall: () => {
            reached.provider = true;
          },
        });
        outcome = { ok: true };
      } catch (error) {
        outcome = { ok: false, error };
      } finally {
        clearTimeout(expiry);
        stopping.signal.removeEventListener('abort', abortRun);
      }

      if (outcome.ok) {
        await complete(job);
      } else if (outcome.error instanceof DeliveryThrottledError) {
        await reschedule(job, outcome.error);
      } else {
        if (!(outcome.error instanceof DeliveryRetryError)) {
          // A retry was already logged by the processor; anything else was not.
          logger.warn('e-mail delivery run failed', {
            queue,
            jobId: job.id,
            deliveryId: job.data.deliveryId,
            error: outcome.error,
          });
        }
        await fail(job, errorCodeOf(outcome.error));
      }
    } finally {
      if (!reached.provider) {
        try {
          await gate.release(slotId);
        } catch (error) {
          // The slot only counts against the window until it is an hour old.
          logger.error('could not give an e-mail send slot back', {
            alert: 'email-gate',
            queue,
            deliveryId: job.data.deliveryId,
            error,
          });
        }
      }
    }
  }

  async function handle(reservation: Reservation): Promise<void> {
    switch (reservation.kind) {
      case 'job':
        await runJob(reservation.job, reservation.slotId);
        return;
      case 'wait': {
        const untilMs = reservation.until.getTime() - Date.now();
        await sleep(Math.max(MIN_WAIT_MS, Math.min(untilMs, maxWaitMs)));
        return;
      }
      case 'idle':
        await sleep(pollingMs);
        return;
    }
  }

  async function loop(): Promise<void> {
    while (!stopping.signal.aborted) {
      let reservation: Reservation;
      try {
        reservation = await gate.reserve();
      } catch (error) {
        logger.error('e-mail rate gate reservation failed', { alert: 'email-gate', queue, error });
        await sleep(pollingMs);
        continue;
      }
      try {
        await handle(reservation);
      } catch (error) {
        // Not expected: every step above handles its own errors. Never end the loop.
        logger.error('e-mail worker loop error', { alert: 'email-gate', queue, error });
        await sleep(pollingMs);
      }
    }
  }

  const loops = Array.from({ length: config.concurrency }, () => loop());
  logger.info('e-mail worker started', { queue, concurrency: config.concurrency });

  let stopped: Promise<void> | undefined;
  return {
    stop() {
      stopped ??= (async () => {
        stopping.abort();
        await Promise.all(loops);
        logger.info('e-mail worker stopped', { queue });
      })();
      return stopped;
    },
  };
}
