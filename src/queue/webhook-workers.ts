/**
 * The webhook worker on pg-boss (T1.6): one worker on the webhook queue and one on its
 * dead letter queue. Like the delivery queues, the webhook queue gets its retry and
 * expiry settings with updateQueue at start-up (data, not schema):
 *   retryLimit      maxAttempts + 1: one run per HTTP call, plus two spare runs for runs
 *                   that end without a call (a crash, a busy dispatch).
 *   retryBackoff    exponential, with jitter, up to retryDelayMax.
 *   expireInSeconds the call timeout plus a margin: a run still active after that is
 *                   given up (its worker died) and retried, or dead-lettered.
 */
import type { JobWithMetadata, PgBoss, WorkOptions } from 'pg-boss';
import type { Logger } from '../logging/logger.js';
import type { WebhookProcessor } from '../modules/webhooks/processor.js';
import { safeJobHandler } from './job-errors.js';
import { WEBHOOK_DEAD_LETTER_QUEUE, WEBHOOK_QUEUE, type WebhookJob } from './webhook-queue.js';

export interface WebhookWorkerConfig {
  concurrency: number;
  maxAttempts: number;
  retryDelaySeconds: number;
  retryDelayMaxSeconds: number;
  timeoutSeconds: number;
  /** How often an idle worker looks for jobs. Default: pg-boss's (2 s). */
  pollingIntervalSeconds?: number;
}

/** Spare runs beyond one per call; see the file comment. */
export const WEBHOOK_SPARE_RUNS = 2;

/** Seconds a run may last beyond the call timeout before pg-boss gives up on it. */
const EXPIRY_MARGIN_SECONDS = 30;

type WorkWithMetadata = WorkOptions & { includeMetadata: true };

export async function startWebhookWorkers(
  boss: PgBoss,
  processor: WebhookProcessor,
  config: WebhookWorkerConfig,
  logger: Logger,
): Promise<void> {
  const polling =
    config.pollingIntervalSeconds === undefined
      ? {}
      : { pollingIntervalSeconds: config.pollingIntervalSeconds };

  await boss.updateQueue(WEBHOOK_QUEUE, {
    retryLimit: config.maxAttempts - 1 + WEBHOOK_SPARE_RUNS,
    retryDelay: config.retryDelaySeconds,
    retryBackoff: true,
    retryDelayMax: config.retryDelayMaxSeconds,
    expireInSeconds: config.timeoutSeconds + EXPIRY_MARGIN_SECONDS,
    deadLetter: WEBHOOK_DEAD_LETTER_QUEUE,
  });
  await boss.work<WebhookJob, undefined, WorkWithMetadata>(
    WEBHOOK_QUEUE,
    { includeMetadata: true, batchSize: 1, localConcurrency: config.concurrency, ...polling },
    safeJobHandler(async (jobs: JobWithMetadata<WebhookJob>[]) => {
      for (const job of jobs) {
        await processor.process(job);
      }
    }),
  );
  await boss.work<WebhookJob>(
    WEBHOOK_DEAD_LETTER_QUEUE,
    { batchSize: 1, ...polling },
    safeJobHandler(async (jobs) => {
      for (const job of jobs) {
        await processor.processDeadLetter(job);
      }
    }),
  );
  logger.info('webhook worker started', {
    queue: WEBHOOK_QUEUE,
    concurrency: config.concurrency,
    maxAttempts: config.maxAttempts,
  });
}
