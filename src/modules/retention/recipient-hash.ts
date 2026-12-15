/**
 * The keyed hash that stands in for a recipient once the retention purge has masked it
 * (T4.3, docs/data-protection.md): HMAC-SHA256 under RECIPIENT_HASH_KEY, in hex.
 *
 * Keyed, not a plain hash: phone numbers are few enough (7 digits in São Tomé and
 * Príncipe) that an unkeyed hash could be reversed by trying them all. With the key kept
 * in the vault, the database alone does not give the numbers back; with the key, support
 * can still answer "was something sent to this number?".
 *
 * The input is the recipient exactly as stored: phone numbers in E.164, e-mail addresses
 * in lower case. A lookup normalises what it is given the same way (normalizeRecipient).
 */
import { createHmac } from 'node:crypto';
import { normalizeStpPhone } from '../notifications/phone.js';

declare const recipientHashKey: unique symbol;
export type RecipientHashKey = Buffer & { readonly [recipientHashKey]: true };

export function parseRecipientHashKey(base64: string): RecipientHashKey {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== 32) throw new Error('RECIPIENT_HASH_KEY must be 32 bytes in base64');
  return key as RecipientHashKey;
}

/** 64 hex characters. */
export function recipientHash(key: RecipientHashKey, storedRecipient: string): string {
  return createHmac('sha256', key).update(storedRecipient, 'utf8').digest('hex');
}

export type RecipientKind = 'phone' | 'email';

/**
 * A recipient as a person gives it, in the form Avisa stores: null when it is not a valid
 * São Tomé and Príncipe mobile number or e-mail address.
 */
export function normalizeRecipient(kind: RecipientKind, input: string): string | null {
  if (kind === 'phone') {
    const result = normalizeStpPhone(input);
    return result.ok ? result.e164 : null;
  }
  const email = input.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+$/.test(email) ? email : null;
}
