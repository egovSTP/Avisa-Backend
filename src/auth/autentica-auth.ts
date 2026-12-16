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

/** Signature, issuer, expiry; a key set that cannot be fetched becomes a 503. */
async function verifyPersonToken(
  token: string,
  keys: JWTVerifyGetKey,
  config: AutenticaAuthConfig,
  audience: string | undefined,
  logger: Logger,
): Promise<JWTPayload> {
  try {
    return await verifyToken(token, keys, {
      issuer: config.issuer,
      algorithms: config.algorithms,
      clockToleranceSeconds: config.clockToleranceSeconds,
      ...(audience === undefined ? {} : { audience }),
      requiredClaims: ['sub'],
    });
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
}

/** An access token, for a person (not a service account), issued to clientId. */
function checkPersonToken(
  payload: JWTPayload,
  config: AutenticaAuthConfig,
  clientId: string,
): string {
  if (payload.typ !== undefined && payload.typ !== 'Bearer') {
    throw new TokenRejected(`not an access token (typ ${JSON.stringify(payload.typ)})`);
  }
  const userId = payload.sub;
  if (userId === undefined || userId === '') throw new TokenRejected('no subject');
  if (payload.azp !== clientId) throw new TokenRejected('token issued to another client');
  const username = readString(payload, ['preferred_username']);
  if (username?.startsWith(config.serviceAccountPrefix) === true) {
    throw new TokenRejected('service account token');
  }
  return userId;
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
  const payload = await verifyPersonToken(token, keys, config, config.audience, logger);
  if (
    options.expectedSubject !== undefined &&
    payload.sub !== undefined &&
    payload.sub !== options.expectedSubject
  ) {
    throw new TokenRejected('subject differs from the ID token');
  }
  const userId = checkPersonToken(payload, config, config.clientId);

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

export interface PortalUserClaims {
  userId: string;
  institutionId: string | undefined;
  /** The token's exp (verifyToken requires it). */
  expiresAt: Date;
}

/**
 * readPortalUserToken: the person a State portal acts for on /me (T6.3). The portal's
 * backend forwards the access token Autentica issued to the portal itself; it is
 * checked like Avisa's own (signature, realm issuer, expiry, typ Bearer, a person, not
 * a service account), except that azp must be the portal's Autentica client
 * (systems.autentica_client_id) and the audience is not checked: Avisa's
 * AUTENTICA_AUDIENCE describes Avisa's tokens, not the portal's. Roles are not read:
 * on /me a person needs none, and a portal's roles mean nothing to Avisa.
 */
export async function readPortalUserToken(
  token: string,
  options: { config: AutenticaAuthConfig; keys: JWTVerifyGetKey; logger: Logger; clientId: string },
): Promise<PortalUserClaims> {
  const { config, keys, logger, clientId } = options;
  const payload = await verifyPersonToken(token, keys, config, undefined, logger);
  const userId = checkPersonToken(payload, config, clientId);
  if (payload.exp === undefined) throw new TokenRejected('no expiry');
  return {
    userId,
    institutionId: readString(payload, config.claims.institutionId),
    expiresAt: new Date(payload.exp * 1000),
  };
}
