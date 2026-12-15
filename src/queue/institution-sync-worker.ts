/**
 * The scheduled refresh of the institutions cache (T4.1), on pg-boss: a cron schedule
 * (UTC) puts a job on the institutions-sync queue, and one worker runs it. The queue's
 * singleton policy keeps one job active at a time; the advisory lock in sync.ts keeps a
 * refresh by an admin from interleaving with it.
 *
 * A failed refresh is not retried within the same run: the cache keeps what it had, an
 * alert is logged, and the next scheduled run tries again.
 *
 * Without the Institutions API configured, the schedule is removed, so a worker started
 * without the credentials does not leave jobs that fail every day.
 */
import type { PgBoss } from 'pg-boss';
import type { Logger } from '../logging/logger.js';
import type { InstitutionSync } from '../modules/institutions/sync.js';
import { safeJobHandler } from './job-errors.js';

export const INSTITUTION_SYNC_QUEUE = 'institutions-sync';

export async function startInstitutionSync(
  boss: PgBoss,
  sync: InstitutionSync | null,
  cron: string,
  logger: Logger,
): Promise<void> {
  if (sync === null) {
    await boss.unschedule(INSTITUTION_SYNC_QUEUE);
    logger.warn(
      'INSTITUTION_API_KEY, PDI_CONSUMER_KEY and PDI_CONSUMER_SECRET are not set: the ' +
        'institutions cache is not refreshed',
    );
    return;
  }
  await boss.updateQueue(INSTITUTION_SYNC_QUEUE, { retryLimit: 0, expireInSeconds: 600 });
  await boss.schedule(INSTITUTION_SYNC_QUEUE, cron, null, { tz: 'UTC' });
  await boss.work(
    INSTITUTION_SYNC_QUEUE,
    { batchSize: 1 },
    safeJobHandler(async () => {
      try {
        await sync.run(null);
      } catch (error) {
        // Already logged with its reason by sync.ts when it is the API; the job ends
        // failed either way and the next run tries again.
        logger.error('institutions sync failed', { alert: 'institutions-sync', error });
        throw error;
      }
    }),
  );
  logger.info('institutions sync scheduled', { queue: INSTITUTION_SYNC_QUEUE, cron });
}
