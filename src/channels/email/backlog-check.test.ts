import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Logger } from '../../logging/logger.js';
import { startEmailBacklogCheck, type EmailBacklogCheck } from './backlog-check.js';
import type { EmailRateStatus } from './rate-gate.js';

const MINUTE = 60_000;

function status(waiting: number): EmailRateStatus {
  return {
    used: 320,
    effective: 320,
    normalCap: 256,
    secondsToNextSlot: 120,
    coolingDownUntil: null,
    waiting,
  };
}

function fakeLogger() {
  return { error: jest.fn(), warn: jest.fn(), info: jest.fn() };
}

let check: EmailBacklogCheck | undefined;

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-14T10:00:00Z') });
});

afterEach(() => {
  check?.stop();
  check = undefined;
  jest.useRealTimers();
});

/** Starts the check with a scripted waiting count per run (the last one repeats). */
function start(waiting: number[]) {
  const logger = fakeLogger();
  const counts = [...waiting];
  const read = jest.fn(() =>
    Promise.resolve(status(counts.length > 1 ? (counts.shift() ?? 0) : (counts[0] ?? 0))),
  );
  check = startEmailBacklogCheck({ status: read, logger: logger as unknown as Logger });
  return { logger, read };
}

function backlogWarnings(logger: ReturnType<typeof fakeLogger>) {
  return logger.warn.mock.calls.filter(
    ([, meta]) => (meta as { alert?: string } | undefined)?.alert === 'email-backlog',
  );
}

describe('e-mail backlog check', () => {
  it('runs every 5 minutes', async () => {
    const { read } = start([0]);
    expect(read).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(read).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(10 * MINUTE);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('warns once the backlog has stayed above the budget for a full window', async () => {
    const { logger } = start([400]);

    // First seen over at 10:05; the check one window later, at 11:05, warns.
    await jest.advanceTimersByTimeAsync(60 * MINUTE);
    expect(backlogWarnings(logger)).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(5 * MINUTE);

    expect(backlogWarnings(logger)).toEqual([
      [
        expect.any(String),
        { alert: 'email-backlog', waiting: 400, effective: 320, used: 320, overForMinutes: 60 },
      ],
    ]);
  });

  it('warns again only after another full window, not at every check', async () => {
    const { logger } = start([400]);
    await jest.advanceTimersByTimeAsync(65 * MINUTE);
    expect(backlogWarnings(logger)).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(55 * MINUTE);
    expect(backlogWarnings(logger)).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(backlogWarnings(logger)).toHaveLength(2);
  });

  it('starts over when a check finds the backlog within the budget', async () => {
    // Over for 30 minutes, back under once, then over again.
    const { logger } = start([...Array<number>(6).fill(400), 100, 400]);
    await jest.advanceTimersByTimeAsync(95 * MINUTE);
    expect(backlogWarnings(logger)).toHaveLength(0);
    // Over again since 10:40: a window later is 11:40.
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    expect(backlogWarnings(logger)).toHaveLength(1);
  });

  it('never warns while the backlog equals the budget', async () => {
    const { logger } = start([320]);
    await jest.advanceTimersByTimeAsync(180 * MINUTE);
    expect(backlogWarnings(logger)).toHaveLength(0);
  });

  it('logs a status it cannot read, and keeps checking', async () => {
    const logger = fakeLogger();
    const failure = new Error('connection terminated');
    const read = jest
      .fn<() => Promise<EmailRateStatus>>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(status(0));
    check = startEmailBacklogCheck({ status: read, logger: logger as unknown as Logger });

    await jest.advanceTimersByTimeAsync(10 * MINUTE);

    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { error: failure });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('stops: no check runs after stop()', async () => {
    const { read } = start([400]);
    await jest.advanceTimersByTimeAsync(5 * MINUTE);
    check?.stop();
    await jest.advanceTimersByTimeAsync(60 * MINUTE);
    expect(read).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});
