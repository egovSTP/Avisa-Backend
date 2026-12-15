/**
 * Who may read /metrics (ADR 0009): Prometheus, with METRICS_TOKEN as a bearer token. The
 * same check on the API's port and on the worker's health port. Without a token
 * configured, /metrics does not exist (404): it is never served open.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

export type MetricsAccess = 'ok' | 'off' | 'unauthorized';

function sameToken(given: string, expected: string): boolean {
  // Hashing first gives equal lengths, so the comparison time says nothing about either.
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Decides from the Authorization header alone. */
export function metricsAccess(
  token: string | undefined,
  authorization: string | undefined,
): MetricsAccess {
  if (token === undefined) return 'off';
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? '');
  if (match?.[1] === undefined) return 'unauthorized';
  return sameToken(match[1], token) ? 'ok' : 'unauthorized';
}

export const METRICS_PATH = '/metrics';
