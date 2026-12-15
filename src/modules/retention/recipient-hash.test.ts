import { createHmac, randomBytes } from 'node:crypto';
import {
  normalizeRecipient,
  parseRecipientHashKey,
  recipientHash,
  type RecipientHashKey,
} from './recipient-hash.js';

const key = parseRecipientHashKey(Buffer.alloc(32, 7).toString('base64'));

describe('recipientHash', () => {
  it('is HMAC-SHA256 of the stored recipient, in hex', () => {
    expect(recipientHash(key, '+2399912345')).toBe(
      createHmac('sha256', Buffer.alloc(32, 7)).update('+2399912345').digest('hex'),
    );
    expect(recipientHash(key, '+2399912345')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('depends on the key', () => {
    const other = randomBytes(32) as RecipientHashKey;
    expect(recipientHash(other, '+2399912345')).not.toBe(recipientHash(key, '+2399912345'));
  });
});

describe('parseRecipientHashKey', () => {
  it('refuses a key that is not 32 bytes', () => {
    expect(() => parseRecipientHashKey(Buffer.alloc(16).toString('base64'))).toThrow(
      'RECIPIENT_HASH_KEY must be 32 bytes in base64',
    );
  });
});

describe('normalizeRecipient', () => {
  it.each([
    ['991 2345', '+2399912345'],
    ['+239 991-2345', '+2399912345'],
    ['002399912345', '+2399912345'],
  ])('stores the phone %s as %s', (input, stored) => {
    expect(normalizeRecipient('phone', input)).toBe(stored);
  });

  it('lower-cases an e-mail address', () => {
    expect(normalizeRecipient('email', ' Joana.Silva@Example.org ')).toBe(
      'joana.silva@example.org',
    );
  });

  it.each([
    ['phone', '2212345'],
    ['phone', 'abc'],
    ['email', 'joana'],
  ] as const)('refuses the %s %s', (kind, input) => {
    expect(normalizeRecipient(kind, input)).toBeNull();
  });
});
