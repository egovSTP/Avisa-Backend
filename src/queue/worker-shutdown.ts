/**
 * The first step of the worker's shutdown (T3.2): stop every queue from taking new jobs at
 * once, then wait for the e-mail loops, for a bounded time.
 *
 * pg-boss's work() workers (SMS, in-app, the dead letter queues, the webhooks, the institutions sync, the retention purge) are told to
 * stop fetching (offWork without waiting) while the e-mail loops stop: otherwise they keep
 * taking jobs for as long as an SMTP run lasts, which only nodemailer's timeouts bound.
 * Their running jobs are waited for by boss.stop(), which comes next. The e-mail loops get
 * at most emailTimeoutMs, so that boss.stop() and the pool close still fit before the
 * shutdown deadline; a run still going then is left to pg-boss's expiry.
 */
import type { PgBoss } from 'pg-boss';
import type { Logger } from '../logging/logger.js';
import { DEAD_LETTER_QUEUE } from './delivery-workers.js';
import { DELIVERY_QUEUES } from './delivery-queue.js';
import type { EmailWorker } from './email-worker.js';
import { INSTITUTION_SYNC_QUEUE } from './institution-sync-worker.js';
import { RETENTION_PURGE_QUEUE } from './retention-purge-worker.js';
import { WEBHOOK_DEAD_LETTER_QUEUE, WEBHOOK_QUEUE } from './webhook-queue.js';

/** Every queue this process may work with work(); offWork on one without workers is a no-op. */
export const WORKED_QUEUES: readonly string[] = [
  DELIVERY_QUEUES.sms,
  DELIVERY_QUEUES.inapp,
  DEAD_LETTER_QUEUE,
  WEBHOOK_QUEUE,
  WEBHOOK_DEAD_LETTER_QUEUE,
  INSTITUTION_SYNC_QUEUE,
  RETENTION_PURGE_QUEUE,
];

/** The e-mail loops' share of the shutdown deadline. */
export const EMAIL_STOP_TIMEOUT_MS = 15_000;

export interface StopFetchingDeps {
  /** Undefined while pg-boss has not started: nothing is fetching then. */
  boss: Pick<PgBoss, 'offWork'> | undefined;
  emailWorker: EmailWorker | undefined;
  logger: Logger;
  queues?: readonly string[];
  emailTimeoutMs?: number;
}

export async function stopFetching(deps: StopFetchingDeps): Promise<void> {
  const { boss, emailWorker, logger } = deps;
  const queues = deps.queues ?? WORKED_QUEUES;
  const emailTimeoutMs = deps.emailTimeoutMs ?? EMAIL_STOP_TIMEOUT_MS;

  async function offWork(queue: string): Promise<void> {
    try {
      await boss?.offWork(queue, { wait: false });
    } catch (error) {
      // boss.stop() stops it anyway; this only made it stop sooner.
      logger.warn('could not stop a queue worker early', { queue, error });
    }
  }

  async function stopEmail(): Promise<void> {
    if (emailWorker === undefined) return;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        resolve('timeout');
      }, emailTimeoutMs);
    });
    try {
      const result = await Promise.race([
        emailWorker.stop().then(() => 'stopped' as const),
        timedOut,
      ]);
      if (result === 'timeout') {
        logger.warn('the e-mail worker did not stop in time; going on with the shutdown', {
          timeoutMs: emailTimeoutMs,
        });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  await Promise.all([...queues.map(offWork), stopEmail()]);
}
