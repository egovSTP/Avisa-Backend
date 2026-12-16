/**
 * The delivery workers on pg-boss: one worker per channel queue that has a handler, and
 * one on the dead letter queue.
 *
 * At start-up each queue gets its retry and expiry settings with updateQueue (a row in
 * pgboss.queue: data, not schema):
 *   retryLimit      maxAttempts + 1: one run per provider attempt, plus two spare runs for
 *                   runs that end without an attempt (a crash, a busy delivery). The
 *                   processor fails a delivery after maxAttempts attempts or on the last run.
 *   retryBackoff    exponential: about retryDelay * 2^n, with jitter, up to retryDelayMax.
 *   expireInSeconds a run still active after this is given up (its worker died or hung):
 *                   pg-boss retries it, or dead-letters it after the last run.
 *   deadLetter      deliver-dead.
 *
 * A channel in fetchLoopChannels gets the same settings but no work() worker: its own
 * loop fetches its jobs (e-mail, through the hourly rate gate: see email-worker.ts).
 */
import type { JobWithMetadata, PgBoss, WorkOptions } from 'pg-boss';
import type { Logger } from '../logging/logger.js';
import type { DeliveryProcessor } from '../modules/deliveries/processor.js';
import { DELIVERY_QUEUES, type DeliveryChannel, type DeliveryJob } from './delivery-queue.js';
import { safeJobHandler } from './job-errors.js';

export const DEAD_LETTER_QUEUE = 'deliver-dead';

export interface ChannelWorkerSettings {
  concurrency: number;
  maxAttempts: number;
  /** This channel's polling interval, in place of pollingIntervalSeconds (in-app: T8.3). */
  pollingIntervalSeconds?: number;
}

export interface DeliveryWorkerConfig {
  channels: Readonly<Partial<Record<DeliveryChannel, ChannelWorkerSettings>>>;
  retryDelaySeconds: number;
  retryDelayMaxSeconds: number;
  jobExpireSeconds: number;
  /** How often an idle worker looks for jobs. Default: pg-boss's (2 s). */
  pollingIntervalSeconds?: number;
  /** Channels whose queue is configured here but worked by a fetch loop of their own. */
  fetchLoopChannels?: readonly DeliveryChannel[];
}

/** Runs with job metadata (retryCount, retryLimit), so the last run is known. */
type WorkWithMetadata = WorkOptions & { includeMetadata: true };

/** Spare runs beyond one per attempt; see the file comment. */
export const SPARE_RUNS = 2;

/** Returns the channels whose queue is set up, fetch-loop channels included. */
export async function startDeliveryWorkers(
  boss: PgBoss,
  processor: DeliveryProcessor,
  config: DeliveryWorkerConfig,
  logger: Logger,
): Promise<DeliveryChannel[]> {
  const polling =
    config.pollingIntervalSeconds === undefined
      ? {}
      : { pollingIntervalSeconds: config.pollingIntervalSeconds };
  const started: DeliveryChannel[] = [];

  for (const [channel, settings] of Object.entries(config.channels) as [
    DeliveryChannel,
    ChannelWorkerSettings,
  ][]) {
    const queue = DELIVERY_QUEUES[channel];
    await boss.updateQueue(queue, {
      retryLimit: settings.maxAttempts - 1 + SPARE_RUNS,
      retryDelay: config.retryDelaySeconds,
      retryBackoff: true,
      retryDelayMax: config.retryDelayMaxSeconds,
      expireInSeconds: config.jobExpireSeconds,
      deadLetter: DEAD_LETTER_QUEUE,
    });
    if (config.fetchLoopChannels?.includes(channel) === true) {
      started.push(channel);
      logger.info('delivery queue configured for its fetch loop', {
        queue,
        maxAttempts: settings.maxAttempts,
      });
      continue;
    }
    await boss.work<DeliveryJob, undefined, WorkWithMetadata>(
      queue,
      {
        includeMetadata: true,
        batchSize: 1,
        localConcurrency: settings.concurrency,
        ...(settings.pollingIntervalSeconds === undefined
          ? polling
          : { pollingIntervalSeconds: settings.pollingIntervalSeconds }),
      },
      // A failed run's error is stored by pg-boss: only its redacted name and message.
      safeJobHandler(async (jobs: JobWithMetadata<DeliveryJob>[]) => {
        for (const job of jobs) {
          await processor.process(job);
        }
      }),
    );
    started.push(channel);
    logger.info('delivery worker started', {
      queue,
      concurrency: settings.concurrency,
      maxAttempts: settings.maxAttempts,
    });
  }

  await boss.work<DeliveryJob>(
    DEAD_LETTER_QUEUE,
    { batchSize: 1, ...polling },
    safeJobHandler(async (jobs) => {
      for (const job of jobs) {
        await processor.processDeadLetter(job);
      }
    }),
  );
  return started;
}
