/**
 * JWT verification shared by both authenticators: signature against a key set (a
 * cached remote JWKS in production, a local one in tests), issuer, audience when
 * configured, algorithm allowlist, and exp/nbf with a small clock tolerance.
 *
 * Failures are classified so the caller can answer 401 for a bad token and 503 when
 * the key set cannot be fetched (our problem, not the caller's).
 */
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';

/** How long a fetched key set is trusted before it is fetched again. */
const JWKS_CACHE_MAX_AGE_MS = 10 * 60_000;
/** After a fetch, an unknown kid waits this long before forcing another one. */
const JWKS_COOLDOWN_MS = 30_000;
const JWKS_TIMEOUT_MS = 5_000;

/**
 * A remote JWKS with caching. An unknown kid triggers a refetch (key rotation), at
 * most once per cooldown, so a flood of forged kids cannot hammer the key server.
 */
export function remoteKeySet(url: URL): JWTVerifyGetKey {
  return createRemoteJWKSet(url, {
    cacheMaxAge: JWKS_CACHE_MAX_AGE_MS,
    cooldownDuration: JWKS_COOLDOWN_MS,
    timeoutDuration: JWKS_TIMEOUT_MS,
  });
}

/** The token is not acceptable. reason is for the logs only, never for the caller. */
export class TokenRejected extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'TokenRejected';
  }
}

/** The key set could not be obtained: the token was not judged at all. */
export class KeySetUnavailable extends Error {
  constructor(cause: unknown) {
    super('the signing key set could not be fetched', { cause });
    this.name = 'KeySetUnavailable';
  }
}

export interface VerifyOptions {
  issuer: string;
  audience?: string;
  algorithms: readonly string[];
  clockToleranceSeconds: number;
  requiredClaims?: readonly string[];
}

/** Wraps a key set so fetch failures are told apart from bad tokens. */
function guarded(keys: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (header, token) => {
    try {
      return await keys(header, token);
    } catch (error) {
      // No key for this kid/alg: the token is the problem, not the key set.
      if (error instanceof errors.JWKSNoMatchingKey) throw new TokenRejected('unknown signing key');
      if (error instanceof errors.JWKSMultipleMatchingKeys) {
        throw new TokenRejected('ambiguous signing key (token has no kid)');
      }
      throw new KeySetUnavailable(error);
    }
  };
}

function reasonOf(error: unknown): string {
  if (error instanceof errors.JWTExpired) return 'expired';
  if (error instanceof errors.JWTClaimValidationFailed) {
    return `claim "${error.claim}" ${error.reason === 'missing' ? 'missing' : 'invalid'}`;
  }
  if (error instanceof errors.JWSSignatureVerificationFailed) return 'bad signature';
  if (error instanceof errors.JOSEAlgNotAllowed) return 'algorithm not allowed';
  if (error instanceof errors.JOSENotSupported) return 'algorithm not supported';
  if (error instanceof errors.JWSInvalid || error instanceof errors.JWTInvalid) return 'malformed';
  return 'invalid';
}

export async function verifyToken(
  token: string,
  keys: JWTVerifyGetKey,
  options: VerifyOptions,
): Promise<JWTPayload> {
  try {
    const { payload } = await jwtVerify(token, guarded(keys), {
      issuer: options.issuer,
      ...(options.audience === undefined ? {} : { audience: options.audience }),
      algorithms: [...options.algorithms],
      clockTolerance: options.clockToleranceSeconds,
      // A token without an expiry would be valid forever.
      requiredClaims: ['exp', ...(options.requiredClaims ?? [])],
    });
    return payload;
  } catch (error) {
    if (error instanceof TokenRejected || error instanceof KeySetUnavailable) throw error;
    if (error instanceof errors.JOSEError) throw new TokenRejected(reasonOf(error));
    throw error;
  }
}
