import { describe, expect, it, jest } from '@jest/globals';
import type { Logger } from '../logging/logger.js';
import type { EmailWorker } from './email-worker.js';
import { stopFetching, WORKED_QUEUES } from './worker-shutdown.js';

function fakeLogger() {
  return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

function fakeBoss() {
  return {
    offWork: jest.fn<(name: string, options?: { wait?: boolean }) => Promise<void>>(() =>
      Promise.resolve(),
    ),
  };
}

/** An e-mail worker whose stop() resolves only when release() is called. */
function heldEmailWorker() {
  let release: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stop = jest.fn(() => stopped);
  const worker: EmailWorker = { stop };
  return {
    worker,
    stop,
    release: () => {
      release();
    },
  };
}

describe('stopFetching', () => {
  it('stops every work() queue from fetching without waiting for the e-mail loops', async () => {
    const boss = fakeBoss();
    const email = heldEmailWorker();
    const logger = fakeLogger();

    const done = stopFetching({
      boss,
      emailWorker: email.worker,
      logger: logger as unknown as Logger,
    });
    // The e-mail loops are still running: every other queue has already been told to stop.
    await Promise.resolve();
    expect(email.stop).toHaveBeenCalledTimes(1);
    expect(boss.offWork.mock.calls.map(([name]) => name).sort()).toEqual([...WORKED_QUEUES].sort());
    for (const [, options] of boss.offWork.mock.calls) expect(options).toEqual({ wait: false });

    email.release();
    await done;
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('works the SMS, in-app, dead letter, webhook, institutions-sync and retention-purge queues, never the e-mail queue', () => {
    expect([...WORKED_QUEUES].sort()).toEqual(
      [
        'deliver-dead',
        'deliver-inapp',
        'deliver-sms',
        'institutions-sync',
        'retention-purge',
        'webhook',
        'webhook-dead',
      ].sort(),
    );
  });

  it('gives up waiting for the e-mail loops after the timeout, with a warning', async () => {
    const email = heldEmailWorker();
    const logger = fakeLogger();
    const started = Date.now();

    await stopFetching({
      boss: fakeBoss(),
      emailWorker: email.worker,
      logger: logger as unknown as Logger,
      emailTimeoutMs: 50,
    });

    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    expect(logger.warn).toHaveBeenCalledWith(
      'the e-mail worker did not stop in time; going on with the shutdown',
      { timeoutMs: 50 },
    );
    email.release();
  });

  it('goes on when a queue cannot be stopped early, and when pg-boss never started', async () => {
    const boss = fakeBoss();
    boss.offWork.mockRejectedValueOnce(new Error('boom'));
    const logger = fakeLogger();
    await stopFetching({ boss, emailWorker: undefined, logger: logger as unknown as Logger });
    expect(logger.warn).toHaveBeenCalledWith(
      'could not stop a queue worker early',
      expect.objectContaining({ queue: WORKED_QUEUES[0] }),
    );

    await expect(
      stopFetching({
        boss: undefined,
        emailWorker: heldEmailWorkerStopped(),
        logger: fakeLogger() as unknown as Logger,
      }),
    ).resolves.toBeUndefined();
  });
});

function heldEmailWorkerStopped(): EmailWorker {
  return { stop: () => Promise.resolve() };
}
