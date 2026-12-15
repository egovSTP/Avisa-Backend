/**
 * The two cookies of the Avisa-Frontend login (ADR 0006). Both are set by this API on
 * Avisa-Frontend's origin (its /api/* is proxied here), and both use the __Host- prefix:
 * the browser only accepts them with Secure, Path=/ and no Domain, so a sibling
 * subdomain can never set or overwrite them. Browsers treat http://localhost as a
 * secure context, so the same cookies work in development.
 *
 * - Session cookie: an opaque random id (256 bits). The database stores only its
 *   SHA-256 (src/modules/auth/repository.ts). Expiry is enforced server-side (idle and
 *   absolute timeouts); Max-Age is the absolute timeout.
 * - Login cookie: the state, nonce and PKCE verifier of one login in progress, signed
 *   with SESSION_SECRET (HMAC-SHA256), valid for LOGIN_COOKIE_TTL_SECONDS. HttpOnly, so
 *   page scripts never see the verifier.
 *
 * SameSite=Lax (not Strict) on both: the callback is a top-level navigation coming from
 * Autentica, another site, and must carry the login cookie.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { parseCookie } from 'cookie';
import type { CookieOptions, Request } from 'express';
import { z } from 'zod';

export const SESSION_COOKIE = '__Host-avisa-session';
export const LOGIN_COOKIE = '__Host-avisa-login';
export const LOGIN_COOKIE_TTL_SECONDS = 10 * 60;

/** Attributes shared by both cookies. __Host- requires secure, path "/" and no domain. */
export const COOKIE_ATTRIBUTES = {
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  path: '/',
} as const satisfies CookieOptions;

/** Value of one cookie of the request, or undefined. Express 5 has no cookie parser. */
export function readCookie(req: Pick<Request, 'headers'>, name: string): string | undefined {
  const header = req.headers.cookie;
  if (header === undefined || header === '') return undefined;
  return parseCookie(header)[name];
}

// --- Session id ----------------------------------------------------------------------

/** A new opaque session id for the cookie: 32 random bytes, base64url. */
export function newSessionId(): string {
  return randomBytes(32).toString('base64url');
}

const SESSION_ID = /^[A-Za-z0-9_-]{43}$/;

/**
 * The database key for a cookie value: SHA-256, lower-case hex. undefined when the value
 * cannot be a session id, so garbage never reaches the database.
 */
export function sessionKey(cookieValue: string | undefined): string | undefined {
  if (cookieValue === undefined || !SESSION_ID.test(cookieValue)) return undefined;
  return createHash('sha256').update(cookieValue).digest('hex');
}

// --- Login transaction (state, nonce, PKCE verifier) ---------------------------------

export interface LoginTransaction {
  state: string;
  nonce: string;
  codeVerifier: string;
  /** Already checked by safeReturnTo. */
  returnTo: string;
  /** Unix time (seconds) after which the cookie is refused. */
  expiresAt: number;
}

const loginTransactionSchema = z
  .object({
    state: z.string().min(1).max(256),
    nonce: z.string().min(1).max(256),
    codeVerifier: z.string().min(43).max(128),
    returnTo: z.string().min(1).max(2_048),
    expiresAt: z.number().int().positive(),
  })
  .strict();

/** Separates this MAC from any other use of SESSION_SECRET. */
const MAC_CONTEXT = 'avisa.login-cookie.v1';

function mac(secret: string, payload: string): Buffer {
  return createHmac('sha256', secret).update(`${MAC_CONTEXT}.${payload}`).digest();
}

/** `<base64url JSON>.<base64url HMAC>`. Signed, not encrypted: nothing in it is secret from the browser. */
export function sealLoginTransaction(transaction: LoginTransaction, secret: string): string {
  const payload = Buffer.from(JSON.stringify(transaction)).toString('base64url');
  return `${payload}.${mac(secret, payload).toString('base64url')}`;
}

export type OpenedLoginTransaction =
  | { ok: true; transaction: LoginTransaction }
  | { ok: false; reason: 'missing' | 'invalid' | 'expired' };

/** Verifies the signature first, then the shape, then the expiry. */
export function openLoginTransaction(
  value: string | undefined,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): OpenedLoginTransaction {
  if (value === undefined || value === '') return { ok: false, reason: 'missing' };
  const dot = value.indexOf('.');
  if (dot <= 0) return { ok: false, reason: 'invalid' };
  const payload = value.slice(0, dot);
  const given = Buffer.from(value.slice(dot + 1), 'base64url');
  const expected = mac(secret, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'invalid' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  const result = loginTransactionSchema.safeParse(parsed);
  if (!result.success) return { ok: false, reason: 'invalid' };
  if (result.data.expiresAt <= nowSeconds) return { ok: false, reason: 'expired' };
  return { ok: true, transaction: result.data };
}

/** Constant-time string comparison (for state). */
export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
