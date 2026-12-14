/**
 * The bounce job (T3.3): every BOUNCE_POLL_INTERVAL_SECONDS, in the worker, read the
 * bounces mailbox and process what is there (processor.ts). Processed bounces go to the
 * processed folder; mail that is not a bounce of ours to the ignored folder, for a person
 * to look at if they wish. Nothing is deleted.
 *
 * With several workers, one runs it at a time: a PostgreSQL advisory lock, held for the
 * run on a connection of its own (no Redis, no hosted scheduler: CLAUDE.md, rule 8). A
 * worker that does not get the lock skips that run. Runs never overlap in one process.
 *
 * A failed run (IMAP down, wrong password, database outage) is logged as an alert and
 * tried again at the next interval; messages not yet handled stay in the mailbox.
 */
import type pg from 'pg';
import type { BounceMailbox, DrainResult } from '../../channels/email/bounce-mailbox.js';
import type { Logger } from '../../logging/logger.js';
import type { BounceProcessor } from './processor.js';

/** pg_try_advisory_lock key of the bounce job: any constant unique within Avisa. */
export const BOUNCE_JOB_LOCK = 31_003;

export type BounceRun = { kind: 'ran'; result: DrainResult } | { kind: 'skipped' };

export interface BounceJob {
  /** One run now (also what the timer calls). */
  runOnce(): Promise<BounceRun>;
  start(): void;
  /** Stops the timer and waits for a run in progress. */
  stop(): Promise<void>;
}

export interface BounceJobDeps {
  pool: pg.Pool;
  mailbox: BounceMailbox;
  processor: BounceProcessor;
  logger: Logger;
  intervalMs: number;
}

export function bounceJob(deps: BounceJobDeps): BounceJob {
  const { pool, mailbox, processor, logger } = deps;
  let timer: NodeJS.Timeout | undefined;
  let first: NodeJS.Timeout | undefined;
  let running: Promise<BounceRun> | undefined;

  async function locked(): Promise<BounceRun> {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      const { rows } = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [BOUNCE_JOB_LOCK],
      );
      if (rows[0]?.locked !== true) return { kind: 'skipped' };
      try {
        const result = await mailbox.drain(async ({ source, arrivedAt }) => {
          const outcome = await processor.process(source, arrivedAt);
          return outcome === 'processed' ? 'processed' : 'ignored';
        });
        return { kind: 'ran', result };
      } finally {
        await client
          .query('SELECT pg_advisory_unlock($1)', [BOUNCE_JOB_LOCK])
          .catch((error: unknown) => {
            // The lock dies with the session: drop the connection rather than reuse it.
            broken = error instanceof Error ? error : new Error(String(error));
          });
      }
    } finally {
      client.release(broken);
    }
  }

  async function run(): Promise<BounceRun> {
    try {
      const outcome = await locked();
      if (outcome.kind === 'ran') {
        const { processed, ignored, failed, remaining, error } = outcome.result;
        if (error !== undefined) {
          logger.error('bounce job stopped on a message; it stays in the mailbox', {
            alert: 'bounces',
            processed,
            ignored,
            remaining,
            error,
          });
        } else if (processed + ignored + failed > 0 || remaining > 0) {
          logger.info('bounce mailbox read', { processed, ignored, remaining });
        }
      }
      return outcome;
    } catch (error) {
      logger.error('bounce job failed: bounces wait in the mailbox for the next run', {
        alert: 'bounces',
        error,
      });
      throw error;
    }
  }

  function runOnce(): Promise<BounceRun> {
    running ??= run().finally(() => {
      running = undefined;
    });
    return running;
  }

  return {
    runOnce,
    start() {
      timer ??= setInterval(() => {
        runOnce().catch(() => undefined); // logged in run()
      }, deps.intervalMs);
      timer.unref();
      // A first run soon after start, not a whole interval later.
      first ??= setTimeout(() => {
        runOnce().catch(() => undefined);
      }, 5_000);
      first.unref();
    },
    async stop() {
      if (timer !== undefined) clearInterval(timer);
      if (first !== undefined) clearTimeout(first);
      timer = undefined;
      first = undefined;
      await running?.catch(() => undefined);
    },
  };
}
