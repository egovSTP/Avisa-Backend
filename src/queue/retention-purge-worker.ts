/**
 * The daily retention purge (T4.3) on pg-boss: a cron schedule (UTC, off-peak by
 * default) puts a job on the retention-purge queue, and one worker runs it. The queue's
 * singleton policy keeps one job active at a time; SKIP LOCKED in the purge keeps two
 * runs from taking the same rows anyway. The job carries no data.
 *
 * A failed run is retried twice, ten minutes apart; then the next scheduled run carries
 * on from where it stopped (each batch is committed on its own).
 *
 * Without RECIPIENT_HASH_KEY the schedule is removed and an alert logged: personal data
 * is then kept past its retention period until the key is set.
 */
import type { PgBoss } from 'pg-boss';
import type { Logger } from '../logging/logger.js';
import type { RetentionPurge } from '../modules/retention/purge.js';
import { safeJobHandler } from './job-errors.js';

export const RETENTION_PURGE_QUEUE = 'retention-purge';

/** Above the purge's own time budget (DEFAULT_MAX_RUN_MS). */
const EXPIRE_IN_SECONDS = 3_600;

export async function startRetentionPurge(
  boss: PgBoss,
  purge: RetentionPurge | null,
  cron: string,
  logger: Logger,
): Promise<void> {
  if (purge === null) {
    await boss.unschedule(RETENTION_PURGE_QUEUE);
    logger.error('RECIPIENT_HASH_KEY is not set: content past its retention is not purged', {
      alert: 'retention-purge',
    });
    return;
  }
  await boss.updateQueue(RETENTION_PURGE_QUEUE, {
    retryLimit: 2,
    retryDelay: 600,
    expireInSeconds: EXPIRE_IN_SECONDS,
  });
  await boss.schedule(RETENTION_PURGE_QUEUE, cron, null, { tz: 'UTC' });
  await boss.work(
    RETENTION_PURGE_QUEUE,
    { batchSize: 1 },
    safeJobHandler(async (jobs) => {
      try {
        await purge.run(jobs[0]?.signal);
      } catch (error) {
        logger.error('retention purge failed', { alert: 'retention-purge', error });
        throw error;
      }
    }),
  );
  logger.info('retention purge scheduled', { queue: RETENTION_PURGE_QUEUE, cron });
}
