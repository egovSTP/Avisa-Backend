/**
 * autenticaAuth: authenticates people using Avisa-Frontend, which calls Avisa directly
 * (not through the PDI) with the user's own Autentica (Keycloak) access token in
 * Authorization: Bearer. ADR 0004.
 *
 * Checks: signature against the realm's JWKS, issuer (the realm), audience when
 * configured, expiry, that it is an access token (typ Bearer, not an ID token), that
 * it was issued to Avisa's client (azp), and that it belongs to a person, not to a
 * service account. Roles: realm roles plus the roles of Avisa's client.
 */
import type { RequestHandler } from 'express';
import type { JWTPayload, JWTVerifyGetKey } from 'jose';
import { ServiceUnavailableError, UnauthorizedError } from '../http/errors.js';
import type { Logger } from '../logging/logger.js';
import { readString, readStrings } from './claims.js';
import type { AutenticaAuthConfig } from './config.js';
import type { UserPrincipal } from './principal.js';
import { KeySetUnavailable, TokenRejected, verifyToken } from './verify.js';

export interface AutenticaAuthOptions {
  config: AutenticaAuthConfig;
  /** The realm's signing keys: remoteKeySet(<issuer>/protocol/openid-connect/certs). */
  keys: JWTVerifyGetKey;
  logger: Logger;
}

const BEARER = /^Bearer\s+(\S+)\s*$/i;
const INVALID_TOKEN = 'A sessão não é válida ou expirou. Inicie sessão novamente.';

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

export function autenticaAuth(options: AutenticaAuthOptions): RequestHandler {
  const { config, keys, logger } = options;

  const reject = (reason: string, detail = INVALID_TOKEN): never => {
    logger.info('authentication rejected', { via: 'autentica', reason });
    throw new UnauthorizedError(detail);
  };

  return async (req, _res, next) => {
    const header = req.get('authorization');
    const token = header === undefined ? undefined : BEARER.exec(header)?.[1];
    if (token === undefined) {
      reject('no bearer token', 'É necessário iniciar sessão no Autentica.');
      return;
    }

    let payload: JWTPayload;
    try {
      payload = await verifyToken(token, keys, { ...config, requiredClaims: ['sub'] });
    } catch (error) {
      if (error instanceof TokenRejected) return reject(error.reason);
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
      reject(`not an access token (typ ${JSON.stringify(payload.typ)})`);
    }
    const userId = payload.sub;
    if (userId === undefined || userId === '') {
      reject('no subject');
      return;
    }
    if (payload.azp !== config.clientId) {
      reject('token issued to another client');
    }
    const username = readString(payload, ['preferred_username']);
    if (username?.startsWith(config.serviceAccountPrefix) === true) {
      reject('service account token on the user path');
    }

    const roles = new Set(readStrings(payload, ['realm_access.roles']));
    const own = clientRoles(payload, config.clientId);
    for (const role of Array.isArray(own) ? own : []) {
      if (typeof role === 'string' && role !== '') roles.add(role);
    }

    const principal: UserPrincipal = {
      kind: 'user',
      userId,
      roles: [...roles],
      institutionId: readString(payload, config.claims.institutionId),
    };
    req.principal = principal;
    next();
  };
}
