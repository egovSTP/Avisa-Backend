import { describe, expect, it, jest } from '@jest/globals';
import type { PgBoss } from 'pg-boss';
import type { Logger } from '../logging/logger.js';
import type { DeliveryProcessor } from '../modules/deliveries/processor.js';
import { DEAD_LETTER_QUEUE, startDeliveryWorkers } from './delivery-workers.js';

function fakeBoss() {
  return {
    updateQueue: jest.fn<(name: string, options: unknown) => Promise<void>>(() =>
      Promise.resolve(),
    ),
    work: jest.fn<(name: string, options: unknown, handler: unknown) => Promise<string>>(() =>
      Promise.resolve('worker-id'),
    ),
  };
}

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logger;
const processor = {} as DeliveryProcessor;

describe('startDeliveryWorkers', () => {
  it('configures a fetch-loop channel queue without starting a work() worker on it', async () => {
    const boss = fakeBoss();
    const started = await startDeliveryWorkers(
      boss as unknown as PgBoss,
      processor,
      {
        channels: {
          sms: { concurrency: 2, maxAttempts: 3 },
          email: { concurrency: 4, maxAttempts: 5 },
        },
        retryDelaySeconds: 30,
        retryDelayMaxSeconds: 3600,
        jobExpireSeconds: 120,
        fetchLoopChannels: ['email'],
      },
      logger,
    );

    const configured = boss.updateQueue.mock.calls.map(([name]) => name);
    expect(configured).toEqual(['deliver-sms', 'deliver-email']);
    expect(boss.updateQueue).toHaveBeenCalledWith('deliver-email', {
      retryLimit: 6,
      retryDelay: 30,
      retryBackoff: true,
      retryDelayMax: 3600,
      expireInSeconds: 120,
      deadLetter: DEAD_LETTER_QUEUE,
    });
    const worked = boss.work.mock.calls.map(([name]) => name);
    expect(worked).toEqual(['deliver-sms', DEAD_LETTER_QUEUE]);
    expect(started).toEqual(['sms', 'email']);
  });

  it('starts a work() worker on every channel when there is no fetch loop', async () => {
    const boss = fakeBoss();
    await startDeliveryWorkers(
      boss as unknown as PgBoss,
      processor,
      {
        channels: { email: { concurrency: 1, maxAttempts: 3 } },
        retryDelaySeconds: 30,
        retryDelayMaxSeconds: 3600,
        jobExpireSeconds: 120,
      },
      logger,
    );

    const worked = boss.work.mock.calls.map(([name]) => name);
    expect(worked).toEqual(['deliver-email', DEAD_LETTER_QUEUE]);
  });

  it('polls a channel at its own interval, the others at the shared one', async () => {
    const boss = fakeBoss();
    await startDeliveryWorkers(
      boss as unknown as PgBoss,
      processor,
      {
        channels: {
          sms: { concurrency: 2, maxAttempts: 3 },
          inapp: { concurrency: 10, maxAttempts: 3, pollingIntervalSeconds: 0.5 },
        },
        retryDelaySeconds: 30,
        retryDelayMaxSeconds: 3600,
        jobExpireSeconds: 120,
        pollingIntervalSeconds: 2,
      },
      logger,
    );

    const polling = Object.fromEntries(
      boss.work.mock.calls.map(([name, options]) => [
        name,
        (options as { pollingIntervalSeconds?: number }).pollingIntervalSeconds,
      ]),
    );
    expect(polling).toEqual({ 'deliver-sms': 2, 'deliver-inapp': 0.5, [DEAD_LETTER_QUEUE]: 2 });
  });
});
