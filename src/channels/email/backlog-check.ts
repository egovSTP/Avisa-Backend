/**
 * The e-mail backlog warning (T3.2). Every 5 minutes the worker reads the rate status;
 * when the e-mails waiting have stayed above the hourly budget for a full window (a check
 * finds them above it, and so did every check since one a window earlier), it logs a
 * warning with `alert: 'email-backlog'`: the hourly cap is too small for the load, and mail
 * will wait longer and longer. It warns again at most once per window while that lasts.
 *
 * `waiting` is pg-boss's cached count (refreshed about once a minute), which is plenty for
 * a check every 5 minutes. A status that cannot be read is logged and skipped.
 */
import type { Logger } from '../../logging/logger.js';
import type { EmailRateStatus } from './rate-gate.js';

export const EMAIL_BACKLOG_CHECK_INTERVAL_MS = 5 * 60_000;
/** The rate window: one hour. */
export const EMAIL_RATE_WINDOW_MS = 60 * 60_000;

export interface EmailBacklogCheck {
  /** Clears the timer; a check already running finishes on its own. */
  stop(): void;
}

export interface EmailBacklogCheckDeps {
  status: () => Promise<EmailRateStatus>;
  logger: Logger;
  intervalMs?: number;
  windowMs?: number;
}

export function startEmailBacklogCheck(deps: EmailBacklogCheckDeps): EmailBacklogCheck {
  const { logger } = deps;
  const windowMs = deps.windowMs ?? EMAIL_RATE_WINDOW_MS;
  /** When a check first found the backlog above the budget, in this run of it. */
  let overSince: number | undefined;
  let lastWarned: number | undefined;
  let running = false;

  async function check(): Promise<void> {
    let status: EmailRateStatus;
    try {
      status = await deps.status();
    } catch (error) {
      logger.warn('could not check the e-mail backlog', { error });
      return;
    }
    const now = Date.now();
    if (status.waiting <= status.effective) {
      overSince = undefined;
      lastWarned = undefined;
      return;
    }
    overSince ??= now;
    if (now - overSince < windowMs) return;
    if (lastWarned !== undefined && now - lastWarned < windowMs) return;
    lastWarned = now;
    logger.warn('e-mails waiting have stayed above the hourly budget for a full window', {
      alert: 'email-backlog',
      waiting: status.waiting,
      effective: status.effective,
      used: status.used,
      overForMinutes: Math.round((now - overSince) / 60_000),
    });
  }

  const timer = setInterval(() => {
    // A slow database must not pile checks up.
    if (running) return;
    running = true;
    void check().finally(() => {
      running = false;
    });
  }, deps.intervalMs ?? EMAIL_BACKLOG_CHECK_INTERVAL_MS);
  // Never keeps the process alive on its own.
  timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
  };
}
