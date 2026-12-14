import { createHmac } from 'node:crypto';
import { computeSignature, signatureHeader, verifySignature } from './signature.js';

const body = '{"notificationId":"n1","status":"delivered"}';
const t = 1_765_707_600;

describe('webhook signature', () => {
  it('is the hex HMAC-SHA256 of "t.body" with the secret', () => {
    const expected = createHmac('sha256', 'whsec_one')
      .update(`${String(t)}.${body}`)
      .digest('hex');

    expect(computeSignature('whsec_one', t, body)).toBe(expected);
    expect(signatureHeader(['whsec_one'], t, body)).toBe(`t=${String(t)},v1=${expected}`);
  });

  it('signs with every secret given, so either verifies during a rotation', () => {
    const header = signatureHeader(['whsec_new', 'whsec_old'], t, body);

    expect(header.split(',')).toHaveLength(3);
    expect(verifySignature(header, body, 'whsec_new', { now: t })).toBe(true);
    expect(verifySignature(header, body, 'whsec_old', { now: t })).toBe(true);
    expect(verifySignature(header, body, 'whsec_other', { now: t })).toBe(false);
  });

  it('never signs without a secret', () => {
    expect(() => signatureHeader([], t, body)).toThrow();
  });

  it('refuses a changed body, an old timestamp and a malformed header', () => {
    const header = signatureHeader(['whsec_one'], t, body);

    expect(verifySignature(header, `${body} `, 'whsec_one', { now: t })).toBe(false);
    expect(verifySignature(header, body, 'whsec_one', { now: t + 301 })).toBe(false);
    expect(verifySignature(header, body, 'whsec_one', { now: t + 299 })).toBe(true);
    expect(verifySignature('v1=abc', body, 'whsec_one', { now: t })).toBe(false);
    expect(verifySignature(`t=${String(t)}`, body, 'whsec_one', { now: t })).toBe(false);
  });
});
