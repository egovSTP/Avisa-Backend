/**
 * API key format and hashing (ADR 0004).
 *
 *   avisa_<43 characters of base64url>   = 32 random bytes, 256 bits
 *   prefix = "avisa_" + the first 8       = shown in lists and logs, not secret
 *   hash   = SHA-256 of the whole key     = the only thing stored
 *
 * A fast hash is enough: the key is random with 256 bits, so there is nothing to guess
 * from the hash, and a slow hash would cost every request.
 */
import { createHash, randomBytes } from 'node:crypto';

export const API_KEY_PREFIX = 'avisa_';
const KEY_FORMAT = /^avisa_[A-Za-z0-9_-]{43}$/;
const PREFIX_LENGTH = API_KEY_PREFIX.length + 8;

export interface GeneratedApiKey {
  /** The key itself: shown once to whoever issued it, never stored. */
  key: string;
  prefix: string;
  hash: string;
}

export function isWellFormedApiKey(value: string): boolean {
  return KEY_FORMAT.test(value);
}

export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

export function prefixOf(key: string): string {
  return key.slice(0, PREFIX_LENGTH);
}

export function generateApiKey(): GeneratedApiKey {
  const key = `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { key, prefix: prefixOf(key), hash: hashApiKey(key) };
}
