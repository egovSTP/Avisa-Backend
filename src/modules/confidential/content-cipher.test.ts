import { randomBytes } from 'node:crypto';
import {
  aad,
  ContentKeyUnavailableError,
  contentKeyId,
  open,
  parseContentKeyring,
  seal,
} from './content-cipher.js';

const keyA = randomBytes(32).toString('base64');
const keyB = randomBytes(32).toString('base64');
const SECRET = { title: 'Decisão sobre o seu processo', body: 'Texto muito pessoal' };

describe('content cipher', () => {
  it('opens what it sealed, and the ciphertext holds nothing in clear', () => {
    const keyring = parseContentKeyring(keyA);
    const sealed = seal(keyring, aad.notification('n-1'), SECRET);
    expect(sealed.keyId).toBe(keyring.current.id);
    expect(sealed.keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(sealed.data.toString('utf8')).not.toContain('Decis');
    expect(sealed.data.toString('latin1')).not.toContain('pessoal');
    expect(open(keyring, aad.notification('n-1'), sealed)).toEqual(SECRET);
  });

  it('uses a fresh IV every time', () => {
    const keyring = parseContentKeyring(keyA);
    const a = seal(keyring, 'x', SECRET);
    const b = seal(keyring, 'x', SECRET);
    expect(a.data.equals(b.data)).toBe(false);
  });

  it('derives the same key id from the same key, and another from another', () => {
    expect(parseContentKeyring(keyA).current.id).toBe(parseContentKeyring(keyA).current.id);
    expect(parseContentKeyring(keyA).current.id).not.toBe(parseContentKeyring(keyB).current.id);
    expect(contentKeyId(Buffer.from(keyA, 'base64'))).toBe(parseContentKeyring(keyA).current.id);
  });

  it('does not open a ciphertext moved to another row', () => {
    const keyring = parseContentKeyring(keyA);
    const sealed = seal(keyring, aad.inboxItem('n-1', 'ana'), SECRET);
    expect(() => open(keyring, aad.inboxItem('n-1', 'rui'), sealed)).toThrow(
      ContentKeyUnavailableError,
    );
  });

  it('does not open an altered ciphertext', () => {
    const keyring = parseContentKeyring(keyA);
    const sealed = seal(keyring, 'x', SECRET);
    const data = Buffer.from(sealed.data);
    data[data.length - 1] = (data[data.length - 1] ?? 0) ^ 1;
    expect(() => open(keyring, 'x', { ...sealed, data })).toThrow(ContentKeyUnavailableError);
  });

  describe('rotation', () => {
    it('opens rows sealed with a previous key, and seals with the new one', () => {
      const before = parseContentKeyring(keyA);
      const old = seal(before, 'x', SECRET);
      const after = parseContentKeyring(keyB, keyA);
      expect(open(after, 'x', old)).toEqual(SECRET);
      expect(seal(after, 'x', SECRET).keyId).toBe(after.current.id);
      expect(seal(after, 'x', SECRET).keyId).not.toBe(old.keyId);
    });

    it('cannot open a row once its key is removed', () => {
      const old = seal(parseContentKeyring(keyA), 'x', SECRET);
      expect(() => open(parseContentKeyring(keyB), 'x', old)).toThrow(/no content key/);
    });

    it('accepts spaces and ignores the current key among the previous ones', () => {
      const keyring = parseContentKeyring(keyB, ` ${keyA} , ${keyB},`);
      expect(keyring.previous.map((k) => k.id)).toEqual([parseContentKeyring(keyA).current.id]);
    });
  });

  it('refuses without a keyring', () => {
    const sealed = seal(parseContentKeyring(keyA), 'x', SECRET);
    expect(() => open(null, 'x', sealed)).toThrow(ContentKeyUnavailableError);
  });

  it('refuses keys that are not 32 bytes in base64', () => {
    expect(() => parseContentKeyring(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
    expect(() => parseContentKeyring(keyA, 'not base64!')).toThrow(/PREVIOUS_KEYS/);
  });
});
