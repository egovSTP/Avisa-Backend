import { randomBytes } from 'node:crypto';
import {
  decryptSecret,
  encryptSecret,
  generateSecret,
  parseMasterKey,
  secretPrefix,
} from './secrets.js';

const key = parseMasterKey(randomBytes(32).toString('base64'));
const systemId = '0190a000-0000-7000-8000-000000000001';

describe('webhook secrets', () => {
  it('generates whsec_ secrets with a 14-character public prefix', () => {
    const { secret, prefix } = generateSecret();

    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(prefix).toBe(secret.slice(0, 14));
    expect(prefix).toMatch(/^whsec_[A-Za-z0-9_-]{8}$/);
    expect(generateSecret().secret).not.toBe(secret);
  });

  it('encrypts and decrypts a secret, never storing it in clear', () => {
    const { secret } = generateSecret();
    const { prefix, encrypted } = encryptSecret(key, systemId, secret);

    expect(prefix).toBe(secretPrefix(secret));
    expect(encrypted.includes(Buffer.from(secret))).toBe(false);
    expect(decryptSecret(key, systemId, prefix, encrypted)).toBe(secret);
  });

  it('uses a new IV each time', () => {
    const { secret } = generateSecret();

    expect(encryptSecret(key, systemId, secret).encrypted).not.toEqual(
      encryptSecret(key, systemId, secret).encrypted,
    );
  });

  it('refuses a wrong key, another system, another prefix or a changed byte', () => {
    const { secret } = generateSecret();
    const { prefix, encrypted } = encryptSecret(key, systemId, secret);
    const otherKey = parseMasterKey(randomBytes(32).toString('base64'));
    const tampered = Buffer.from(encrypted);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;

    expect(() => decryptSecret(otherKey, systemId, prefix, encrypted)).toThrow();
    expect(() =>
      decryptSecret(key, '0190a000-0000-7000-8000-000000000002', prefix, encrypted),
    ).toThrow();
    expect(() => decryptSecret(key, systemId, 'whsec_AAAAAAAA', encrypted)).toThrow();
    expect(() => decryptSecret(key, systemId, prefix, tampered)).toThrow();
    expect(() => decryptSecret(key, systemId, prefix, encrypted.subarray(0, 20))).toThrow();
  });

  it('accepts only a 32-byte master key', () => {
    expect(() => parseMasterKey(randomBytes(16).toString('base64'))).toThrow();
  });
});
