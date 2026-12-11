import { createHash } from 'node:crypto';
import { generateApiKey, hashApiKey, isWellFormedApiKey, prefixOf } from './keys.js';

describe('API keys', () => {
  it('are avisa_ plus 43 base64url characters (256 random bits)', () => {
    const { key } = generateApiKey();

    expect(key).toMatch(/^avisa_[A-Za-z0-9_-]{43}$/);
    expect(isWellFormedApiKey(key)).toBe(true);
  });

  it('are different every time', () => {
    const keys = new Set(Array.from({ length: 100 }, () => generateApiKey().key));
    expect(keys.size).toBe(100);
  });

  it('come with a public prefix and the SHA-256 hash, never stored together with the key', () => {
    const generated = generateApiKey();

    expect(generated.prefix).toBe(generated.key.slice(0, 14));
    expect(generated.prefix).toMatch(/^avisa_[A-Za-z0-9_-]{8}$/);
    expect(generated.hash).toBe(createHash('sha256').update(generated.key).digest('hex'));
    expect(hashApiKey(generated.key)).toBe(generated.hash);
    expect(prefixOf(generated.key)).toBe(generated.prefix);
  });

  it('refuse anything else as malformed', () => {
    const { key } = generateApiKey();
    for (const bad of [
      '',
      'avisa_',
      key.slice(0, -1),
      `${key}x`,
      ` ${key}`,
      key.replace('avisa_', 'other_'),
    ]) {
      expect(isWellFormedApiKey(bad)).toBe(false);
    }
  });
});
