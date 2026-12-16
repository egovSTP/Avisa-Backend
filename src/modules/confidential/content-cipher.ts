/**
 * Encryption at rest of confidential content (T9.2, ADR 0011): AES-256-GCM under
 * CONTENT_ENCRYPTION_KEY, with the key's id stored next to every ciphertext so the key can
 * be rotated (docs/data-protection.md, "Confidential messages").
 *
 * What is sealed is a JSON value: a notification's whole content (notification_contents),
 * or an inbox item's title, body and link (inbox_items). The sealed bytes are
 * IV (12) | tag (16) | ciphertext. Each ciphertext is bound to its row by the additional
 * authenticated data (aad below): copied to another notification or another person's
 * item, it no longer opens.
 *
 * The key id is derived from the key (the first 8 bytes of a SHA-256 over it, in hex), so
 * the API and the worker agree on it with nothing more to configure, and it says nothing
 * usable about the key. Sealing always uses the current key; opening uses whichever key
 * the row names: the current one or one of CONTENT_ENCRYPTION_PREVIOUS_KEYS.
 *
 * Never log what is sealed or opened.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** 16 hex characters. */
export const KEY_ID_PATTERN = /^[0-9a-f]{16}$/;

export interface ContentKey {
  readonly id: string;
  readonly key: Buffer;
}

/** The key that seals, and the earlier ones still needed to open older rows. */
export interface ContentKeyring {
  readonly current: ContentKey;
  readonly previous: readonly ContentKey[];
}

/** A ciphertext and the id of the key that sealed it: the row's sealed and key_id. */
export interface Sealed {
  keyId: string;
  data: Buffer;
}

/** The row names a key this process does not have, or the ciphertext does not open. */
export class ContentKeyUnavailableError extends Error {
  override readonly name = 'ContentKeyUnavailableError';
}

export function contentKeyId(key: Buffer): string {
  return createHash('sha256')
    .update('avisa-content-key-id:')
    .update(key)
    .digest('hex')
    .slice(0, 16);
}

function parseKey(base64: string, name: string): ContentKey {
  const trimmed = base64.trim();
  const key = Buffer.from(trimmed, 'base64');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || key.length !== KEY_BYTES) {
    throw new Error(`${name} must be 32 bytes in base64`);
  }
  return { id: contentKeyId(key), key };
}

/** CONTENT_ENCRYPTION_KEY, and CONTENT_ENCRYPTION_PREVIOUS_KEYS (comma-separated). */
export function parseContentKeyring(
  current: string,
  previous?: string | readonly string[],
): ContentKeyring {
  const currentKey = parseKey(current, 'CONTENT_ENCRYPTION_KEY');
  const previousKeys = (typeof previous === 'string' ? previous.split(',') : (previous ?? []))
    .map((value) => value.trim())
    .filter((value) => value !== '')
    .map((value) => parseKey(value, 'CONTENT_ENCRYPTION_PREVIOUS_KEYS'))
    .filter((key) => key.id !== currentKey.id);
  return { current: currentKey, previous: previousKeys };
}

/** The keyring from the environment, or null when CONTENT_ENCRYPTION_KEY is not set. */
export function contentKeyringFromEnv(env: {
  CONTENT_ENCRYPTION_KEY?: string | undefined;
  CONTENT_ENCRYPTION_PREVIOUS_KEYS?: string | readonly string[] | undefined;
}): ContentKeyring | null {
  return env.CONTENT_ENCRYPTION_KEY === undefined
    ? null
    : parseContentKeyring(env.CONTENT_ENCRYPTION_KEY, env.CONTENT_ENCRYPTION_PREVIOUS_KEYS);
}

/** What a ciphertext is bound to. */
export const aad = {
  notification: (notificationId: string): string => `avisa-content:notification:${notificationId}`,
  inboxItem: (notificationId: string, userId: string): string =>
    `avisa-content:inbox:${notificationId}:${userId}`,
};

export function seal(keyring: ContentKeyring, boundTo: string, value: unknown): Sealed {
  const { id, key } = keyring.current;
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(boundTo, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { keyId: id, data: Buffer.concat([iv, cipher.getAuthTag(), ciphertext]) };
}

/**
 * The value sealed for `boundTo`. Throws ContentKeyUnavailableError when the key is not in
 * the keyring (removed too early, or the process lacks it) or the ciphertext does not open
 * (altered, or moved from another row).
 */
export function open(keyring: ContentKeyring | null, boundTo: string, sealed: Sealed): unknown {
  if (keyring === null) {
    throw new ContentKeyUnavailableError('CONTENT_ENCRYPTION_KEY is not set');
  }
  const key = [keyring.current, ...keyring.previous].find((k) => k.id === sealed.keyId);
  if (key === undefined) {
    throw new ContentKeyUnavailableError(`no content key with id ${sealed.keyId}`);
  }
  const { data } = sealed;
  if (data.length <= IV_BYTES + TAG_BYTES) {
    throw new ContentKeyUnavailableError('sealed content is too short');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key.key, data.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(boundTo, 'utf8'));
    decipher.setAuthTag(data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const plaintext = Buffer.concat([
      decipher.update(data.subarray(IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
    return JSON.parse(plaintext) as unknown;
  } catch {
    // Never the cause: it could quote what it failed on.
    throw new ContentKeyUnavailableError(`sealed content does not open with key ${key.id}`);
  }
}
