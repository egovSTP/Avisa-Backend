/**
 * readUserAccessToken: what Avisa learns about a person from the access token Autentica
 * returns at login (ADR 0006). Called once, by the login callback, on the token it has
 * just received from the token endpoint; the token is then dropped, never stored or
 * sent anywhere. The session keeps the result.
 *
 * Checks (defence in depth, the token came straight from Autentica): signature against
 * the realm's JWKS, issuer (the realm), audience when configured, expiry, that it is an
 * access token (typ Bearer), that it was issued to Avisa's client (azp), that its subject
 * is the ID token's, and that it belongs to a person, not to a service account.
 * Roles: realm roles plus the roles of Avisa's client. Institution: the configured claims.
 */
import type { JWTPayload, JWTVerifyGetKey } from 'jose';
import { ServiceUnavailableError } from '../http/errors.js';
import type { Logger } from '../logging/logger.js';
import { readString, readStrings } from './claims.js';
import type { AutenticaAuthConfig } from './config.js';
import { KeySetUnavailable, TokenRejected, verifyToken } from './verify.js';

export interface UserClaims {
  /** Autentica (Keycloak) subject. */
  userId: string;
  roles: string[];
  institutionId: string | undefined;
  institutionName: string | undefined;
}

export interface ReadAccessTokenOptions {
  config: AutenticaAuthConfig;
  /** The realm's signing keys: remoteKeySet(<issuer>/protocol/openid-connect/certs). */
  keys: JWTVerifyGetKey;
  logger: Logger;
  /** The ID token's sub: the access token must be for the same person. */
  expectedSubject?: string;
}

/** Keycloak nests client roles under the client id, which may contain dots. */
function clientRoles(payload: JWTPayload, clientId: string): unknown {
  const access = payload.resource_access;
  if (typeof access !== 'object' || access === null || !Object.hasOwn(access, clientId)) {
    return undefined;
  }
  const entry = (access as Record<string, unknown>)[clientId];
  return typeof entry === 'object' && entry !== null
    ? (entry as { roles?: unknown }).roles
    : undefined;
}

/**
 * Throws TokenRejected (reason for the logs only) when the token is not acceptable, and
 * ServiceUnavailableError when the realm keys cannot be fetched.
 */
export async function readUserAccessToken(
  token: string,
  options: ReadAccessTokenOptions,
): Promise<UserClaims> {
  const { config, keys, logger } = options;

  let payload: JWTPayload;
  try {
    payload = await verifyToken(token, keys, { ...config, requiredClaims: ['sub'] });
  } catch (error) {
    if (error instanceof KeySetUnavailable) {
      logger.error('Autentica signing keys unavailable', { error: error.cause });
      throw new ServiceUnavailableError(
        'Não foi possível validar a sessão neste momento. Tente novamente mais tarde.',
        { cause: error },
      );
    }
    throw error;
  }

  if (payload.typ !== undefined && payload.typ !== 'Bearer') {
    throw new TokenRejected(`not an access token (typ ${JSON.stringify(payload.typ)})`);
  }
  const userId = payload.sub;
  if (userId === undefined || userId === '') throw new TokenRejected('no subject');
  if (options.expectedSubject !== undefined && userId !== options.expectedSubject) {
    throw new TokenRejected('subject differs from the ID token');
  }
  if (payload.azp !== config.clientId) throw new TokenRejected('token issued to another client');
  const username = readString(payload, ['preferred_username']);
  if (username?.startsWith(config.serviceAccountPrefix) === true) {
    throw new TokenRejected('service account token');
  }

  const roles = new Set(readStrings(payload, ['realm_access.roles']));
  const own = clientRoles(payload, config.clientId);
  for (const role of Array.isArray(own) ? own : []) {
    if (typeof role === 'string' && role !== '') roles.add(role);
  }

  return {
    userId,
    roles: [...roles],
    institutionId: readString(payload, config.claims.institutionId),
    institutionName: readString(payload, config.claims.institutionName),
  };
}
