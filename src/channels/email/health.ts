/**
 * Readiness of the SMTP login (T3.1): connect, STARTTLS and log in, for the default
 * sender's credentials and every other login the worker has used. Part of the worker's
 * /health/ready, not the API's: an SMTP problem stops e-mail, not the API.
 *
 * A probe every few seconds would open an SMTP session each time, so a result is reused
 * for a while: a success for okForMs, a failure for failedForMs (shorter, so recovery
 * shows soon).
 */
import { DEFAULT_CREDENTIAL_REF } from '../../config/smtp.js';
import type { ReadinessCheck } from '../../modules/health/service.js';
import type { SmtpTransports } from './transports.js';

export interface SmtpCheckOptions {
  okForMs?: number;
  failedForMs?: number;
  now?: () => number;
}

export function smtpCheck(
  transports: SmtpTransports,
  options: SmtpCheckOptions = {},
): ReadinessCheck & { verifyNow(): Promise<void> } {
  const okForMs = options.okForMs ?? 60_000;
  const failedForMs = options.failedForMs ?? 15_000;
  const now = options.now ?? Date.now;
  let last: { at: number; error: Error | undefined } | undefined;
  let running: Promise<void> | undefined;

  async function verifyAll(): Promise<void> {
    const refs = new Set([DEFAULT_CREDENTIAL_REF, ...transports.refs()]);
    try {
      await Promise.all([...refs].map((ref) => transports.verify(ref)));
      last = { at: now(), error: undefined };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error('SMTP verification failed');
      last = { at: now(), error: failure };
      throw failure;
    }
  }

  function verifyNow(): Promise<void> {
    running ??= verifyAll().finally(() => {
      running = undefined;
    });
    return running;
  }

  return {
    name: 'smtp',
    verifyNow,
    async check() {
      if (last !== undefined) {
        const age = now() - last.at;
        if (last.error === undefined && age < okForMs) return;
        if (last.error !== undefined && age < failedForMs) throw last.error;
      }
      await verifyNow();
    },
  };
}
