/**
 * The Avisa-Signature header of a webhook (T1.6), in the style integrators know from other
 * webhook providers:
 *
 *   Avisa-Signature: t=1765707600,v1=<hex HMAC-SHA256 of "1765707600.<body>">[,v1=...]
 *
 * One v1 per secret still valid: during a rotation both the old and the new secret sign,
 * so a receiver that knows either one accepts the call. The receiver also checks that t
 * is recent, so a captured call cannot be replayed later (docs/webhooks.md).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'Avisa-Signature';
export const EVENT_ID_HEADER = 'Avisa-Event-Id';

export function computeSignature(secret: string, timestamp: number, body: string): string {
  return createHmac('sha256', secret)
    .update(`${String(timestamp)}.${body}`)
    .digest('hex');
}

/** The header value; secrets newest first. Throws without any secret: never unsigned. */
export function signatureHeader(
  secrets: readonly string[],
  timestamp: number,
  body: string,
): string {
  if (secrets.length === 0) throw new Error('a webhook needs at least one secret to sign it');
  return [
    `t=${String(timestamp)}`,
    ...secrets.map((secret) => `v1=${computeSignature(secret, timestamp, body)}`),
  ].join(',');
}

export interface VerifyOptions {
  /** Seconds a signature stays acceptable; default 300. */
  toleranceSeconds?: number;
  /** Unix seconds; default now. */
  now?: number;
}

/**
 * What a receiver does, here for tests and as the reference for docs/webhooks.md: true if
 * the header is well formed, recent, and one of its v1 values matches the secret.
 */
export function verifySignature(
  header: string,
  body: string,
  secret: string,
  options: VerifyOptions = {},
): boolean {
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const [name, value] = part.trim().split('=', 2);
    if (name === 't' && value !== undefined && /^\d+$/.test(value)) timestamp = Number(value);
    if (name === 'v1' && value !== undefined) signatures.push(value);
  }
  if (timestamp === undefined || signatures.length === 0) return false;
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > (options.toleranceSeconds ?? 300)) return false;

  const expected = Buffer.from(computeSignature(secret, timestamp, body), 'hex');
  return signatures.some((signature) => {
    const given = Buffer.from(signature, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
