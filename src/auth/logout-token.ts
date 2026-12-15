/**
 * Validation of back-channel logout tokens (OpenID Connect Back-Channel Logout 1.0,
 * section 2.6), sent by Autentica to POST /auth/backchannel-logout.
 *
 * Checks: a JWS signed by a key of the realm JWKS with an asymmetric algorithm; iss; aud
 * contains our client id; iat present, not in the future and at most
 * LOGOUT_TOKEN_MAX_AGE_SECONDS old; exp, when present, not passed; jti present; the
 * events claim has the back-channel logout event (a JSON object); sid and/or sub
 * present; no nonce (so an ID token can never pass as a logout token).
 *
 * Replay (jti already seen) is checked by the caller, which has the store. Errors carry
 * a short reason for logs, never the token or its claims.
 */
import { errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';

export const BACKCHANNEL_LOGOUT_EVENT = 'http://schemas.openid.net/event/backchannel-logout';
export const LOGOUT_TOKEN_MAX_AGE_SECONDS = 120;
export const LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS = 30;

const ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
];
const MAX_ID_LENGTH = 255;

export type LogoutTokenRefusal =
  | 'malformed'
  | 'signature'
  | 'issuer'
  | 'audience'
  | 'iat'
  | 'expired'
  | 'jti'
  | 'events'
  | 'subject'
  | 'nonce';

export class InvalidLogoutTokenError extends Error {
  constructor(
    readonly reason: LogoutTokenRefusal,
    options?: { cause?: unknown },
  ) {
    super(`invalid logout token (${reason})`, options);
    this.name = 'InvalidLogoutTokenError';
  }
}

/** The realm's keys could not be fetched; the token was not judged. */
export class LogoutKeysUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('realm JWKS unavailable', options);
    this.name = 'LogoutKeysUnavailableError';
  }
}

export interface LogoutTokenClaims {
  iss: string;
  jti: string;
  sid?: string;
  sub?: string;
  /** Until when the jti must be remembered to refuse a replay. */
  rememberUntil: Date;
}

export interface LogoutTokenExpectations {
  issuer: string;
  clientId: string;
  keys: JWTVerifyGetKey;
  /** Defaults to now; tests pass a fixed time. */
  now?: Date;
}

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value.length <= MAX_ID_LENGTH;

export async function verifyLogoutToken(
  token: string,
  expected: LogoutTokenExpectations,
): Promise<LogoutTokenClaims> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, expected.keys, {
      algorithms: ALGORITHMS,
      issuer: expected.issuer,
      audience: expected.clientId,
      requiredClaims: ['iat'],
      maxTokenAge: LOGOUT_TOKEN_MAX_AGE_SECONDS,
      clockTolerance: LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS,
      currentDate: expected.now ?? new Date(),
    }));
  } catch (error) {
    // The JWKS could not be fetched: Autentica's problem, not the token's.
    if (
      error instanceof TypeError ||
      error instanceof errors.JWKSTimeout ||
      error instanceof errors.JWKSInvalid
    ) {
      throw new LogoutKeysUnavailableError({ cause: error });
    }
    throw new InvalidLogoutTokenError(refusalOf(error), { cause: error });
  }

  if (!isId(payload.jti)) throw new InvalidLogoutTokenError('jti');

  const events = payload.events;
  const event =
    typeof events === 'object' && events !== null && !Array.isArray(events)
      ? (events as Record<string, unknown>)[BACKCHANNEL_LOGOUT_EVENT]
      : undefined;
  if (typeof event !== 'object' || event === null || Array.isArray(event)) {
    throw new InvalidLogoutTokenError('events');
  }

  const sid: unknown = payload.sid;
  const sub: unknown = payload.sub;
  if ((sid !== undefined && !isId(sid)) || (sub !== undefined && !isId(sub))) {
    throw new InvalidLogoutTokenError('subject');
  }
  if (sid === undefined && sub === undefined) throw new InvalidLogoutTokenError('subject');
  if ('nonce' in payload) throw new InvalidLogoutTokenError('nonce');

  // Accepted until iat + max age, or exp if later; remembered a little longer.
  const iat = payload.iat ?? 0;
  const acceptedUntil = Math.max(iat + LOGOUT_TOKEN_MAX_AGE_SECONDS, payload.exp ?? 0);
  const rememberUntil = new Date((acceptedUntil + LOGOUT_TOKEN_CLOCK_TOLERANCE_SECONDS) * 1000);

  return {
    iss: expected.issuer,
    jti: payload.jti,
    ...(sid === undefined ? {} : { sid }),
    ...(sub === undefined ? {} : { sub }),
    rememberUntil,
  };
}

function refusalOf(error: unknown): LogoutTokenRefusal {
  // maxTokenAge exceeded is a JWTExpired on the iat claim.
  if (error instanceof errors.JWTExpired) return error.claim === 'iat' ? 'iat' : 'expired';
  if (error instanceof errors.JWTClaimValidationFailed) {
    switch (error.claim) {
      case 'iss':
        return 'issuer';
      case 'aud':
        return 'audience';
      case 'iat':
        return 'iat';
      default:
        return 'malformed';
    }
  }
  if (
    error instanceof errors.JWSSignatureVerificationFailed ||
    error instanceof errors.JWKSNoMatchingKey ||
    error instanceof errors.JOSEAlgNotAllowed
  ) {
    return 'signature';
  }
  return 'malformed';
}
