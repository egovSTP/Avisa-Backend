/**
 * The hourly e-mail budget (T3.2). The hosting provider caps outgoing mail per hour;
 * Avisa stays below that cap with a safety margin and keeps a share of it for
 * high-priority e-mail, which normal e-mail may not use.
 */

export interface EmailRateConfig {
  /** The provider's cap on e-mails (recipients) per hour. */
  limitPerHour: number;
  /** Fraction of the cap Avisa allows itself, in (0, 1]. */
  safetyMargin: number;
  /** Fraction of the allowed budget kept for high-priority e-mail, in [0, 1). */
  priorityReserve: number;
}

export interface EmailRateBudget {
  /** E-mails per hour Avisa sends at most, high priority included. */
  effective: number;
  /** E-mails per hour normal priority may use; the rest is reserved. */
  normalCap: number;
}

export const HIGH_PRIORITY = 10;
export const NORMAL_PRIORITY = 0;
/** Name of the rate bucket every e-mail send is counted in. */
export const EMAIL_RATE_BUCKET = 'smtp';

/** Throws RangeError when the configuration leaves no room for a single e-mail. */
export function emailRateBudget(config: EmailRateConfig): EmailRateBudget {
  const effective = Math.floor(config.limitPerHour * config.safetyMargin);
  const normalCap = Math.floor(effective * (1 - config.priorityReserve));
  if (effective < 1) {
    throw new RangeError('the hourly e-mail limit leaves no room for one e-mail after the margin');
  }
  if (normalCap < 1) {
    throw new RangeError('the priority reserve leaves no room for normal e-mail');
  }
  return { effective, normalCap };
}
