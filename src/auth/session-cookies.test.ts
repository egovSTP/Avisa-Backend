import { safeReturnTo } from './return-to.js';
import {
  newSessionId,
  openLoginTransaction,
  sealLoginTransaction,
  sessionKey,
  type LoginTransaction,
} from './session-cookies.js';

const SECRET = 'a-test-session-secret-of-at-least-32-chars';
const transaction: LoginTransaction = {
  state: 'state',
  nonce: 'nonce',
  codeVerifier: 'v'.repeat(43),
  returnTo: '/envios',
  expiresAt: 2_000_000_000,
};

describe('login cookie', () => {
  it('opens what it sealed', () => {
    const sealed = sealLoginTransaction(transaction, SECRET);
    expect(openLoginTransaction(sealed, SECRET, 1_000)).toEqual({ ok: true, transaction });
  });

  it('refuses another secret, a changed payload, an expired one and garbage', () => {
    const sealed = sealLoginTransaction(transaction, SECRET);
    const [, mac] = sealed.split('.');
    const changed = `${Buffer.from(JSON.stringify({ ...transaction, returnTo: '/x' })).toString('base64url')}.${mac ?? ''}`;
    expect(openLoginTransaction(sealed, `${SECRET}!`, 1_000)).toMatchObject({ reason: 'invalid' });
    expect(openLoginTransaction(changed, SECRET, 1_000)).toMatchObject({ reason: 'invalid' });
    expect(openLoginTransaction(sealed, SECRET, 2_000_000_000)).toMatchObject({
      reason: 'expired',
    });
    expect(openLoginTransaction('nonsense', SECRET)).toMatchObject({ reason: 'invalid' });
    expect(openLoginTransaction(undefined, SECRET)).toMatchObject({ reason: 'missing' });
  });
});

describe('session id', () => {
  it('is 256 random bits; only well-formed values get a key', () => {
    const id = newSessionId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newSessionId()).not.toBe(id);
    expect(sessionKey(id)).toMatch(/^[0-9a-f]{64}$/);
    expect(sessionKey("' OR 1=1 --")).toBeUndefined();
    expect(sessionKey(undefined)).toBeUndefined();
  });
});

describe('safeReturnTo', () => {
  it.each([
    ['/envios', '/envios'],
    ['/envios?pagina=2#topo', '/envios?pagina=2#topo'],
    ['/a/../b', '/b'],
  ])('keeps %s', (value, expected) => {
    expect(safeReturnTo(value)).toBe(expected);
  });

  it.each([
    'https://evil.example/',
    '//evil.example',
    '/\\evil.example',
    '/..//evil.example',
    'envios',
    '/a\nb',
    '',
    42,
  ])('turns %p into /', (value) => {
    expect(safeReturnTo(value)).toBe('/');
  });
});
