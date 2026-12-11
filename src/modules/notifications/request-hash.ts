/**
 * The fingerprint of a request, stored with its notification (notifications.request_hash)
 * to tell an idempotent retry from a reused key.
 *
 * It is taken from the request as validated: phone numbers in E.164, e-mail addresses in
 * lower case, the reference trimmed. So "991 2345" and "+2399912345" are the same request,
 * while any real change (another channel, recipient, text or variable) is not. Object
 * keys are sorted; array order is kept (channels in another order is another request
 * only in form, so channels are sorted too).
 */
import { createHash } from 'node:crypto';
import type { NotificationRequest } from './schemas.js';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}

export function requestHash(request: NotificationRequest): string {
  const normalized = { ...request, channels: [...request.channels].sort() };
  return createHash('sha256')
    .update(JSON.stringify(canonical(normalized)))
    .digest('hex');
}
