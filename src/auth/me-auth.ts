/**
 * meAuth: the `me` access (T6.3). /me has two callers:
 *
 * - Avisa-Frontend, with the session cookie (ADR 0006): exactly the frontend access,
 *   CSRF check included.
 * - A State portal's backend, through the PDI (ADR 0004): its Avisa API key, plus the
 *   person's Autentica access token in X-User-Token. The token must have been issued to
 *   that system's own portal client (systems.autentica_client_id); the person is the
 *   token's subject, never an id the portal sends. The principal carries the portal's
 *   system, and /me then limits itself to what that system sent.
 *
 * The API-key header decides which caller it is. A browser cannot send it to Avisa:
 * there is no CORS, so a cross-site request with a custom header never gets past the
 * preflight, and the key never reaches the browser anyway.
 *
 * 401: no token, or not an acceptable one. 403: the system has no portal client in
 * Autentica. 503: the realm's keys cannot be fetched. The token is never logged.
 */
import type { Request, RequestHandler, Response } from 'express';
import type { JWTVerifyGetKey } from 'jose';
import { ForbiddenError, UnauthorizedError } from '../http/errors.js';
import type { Logger } from '../logging/logger.js';
import { readPortalUserToken } from './autentica-auth.js';
import type { AutenticaAuthConfig } from './config.js';
import type { UserPrincipal } from './principal.js';
import { TokenRejected } from './verify.js';

/** Where a portal puts the person's Autentica access token. */
export const USER_TOKEN_HEADER = 'X-User-Token';

const INVALID_USER_TOKEN = 'O token do utilizador não é válido ou expirou.';

export interface MeAuthOptions {
  /** The pdi access: authenticates the portal's system by its API key. */
  apiKey: RequestHandler;
  /** The lower-case header the API key comes in. */
  apiKeyHeader: string;
  /** The frontend access: the session cookie. */
  session: RequestHandler;
  autentica: AutenticaAuthConfig;
  keys: JWTVerifyGetKey;
  logger: Logger;
}

/**
 * Runs another authenticator to completion: true when it called next(). Those used here
 * refuse by throwing; an error passed to next() is rethrown all the same.
 */
async function ran(handler: RequestHandler, req: Request, res: Response): Promise<boolean> {
  let passed = false;
  let failure: unknown;
  await Promise.resolve(
    handler(req, res, (error?: unknown) => {
      if (error === undefined || error === null) passed = true;
      else failure = error;
    }),
  );
  if (failure !== undefined) {
    throw failure instanceof Error ? failure : new Error('authenticator refused the request');
  }
  return passed;
}

function bearerless(value: string): string {
  const match = /^Bearer\s+(.+)$/i.exec(value);
  return (match?.[1] ?? value).trim();
}

export function meAuth(options: MeAuthOptions): RequestHandler {
  const { apiKey, apiKeyHeader, session, autentica, keys, logger } = options;

  const reject = (reason: string, error: Error, extra: Record<string, unknown>): never => {
    logger.info('authentication rejected', { via: 'portal-user', reason, ...extra });
    throw error;
  };

  return async (req, res, next) => {
    if (req.get(apiKeyHeader) === undefined) {
      if (await ran(session, req, res)) next();
      return;
    }
    if (!(await ran(apiKey, req, res))) return;
    const system = req.principal;
    // apiKeyAuth sets a system principal or throws; anything else fails closed.
    if (system?.kind !== 'system') throw new UnauthorizedError('O pedido não está autenticado.');
    req.principal = undefined;

    const who = { system: system.systemName, prefix: system.apiKeyPrefix };
    if (system.autenticaClientId === undefined) {
      reject(
        'system has no Autentica portal client',
        new ForbiddenError(
          'Este sistema não tem um cliente no Autentica registado no Avisa: não pode consultar a caixa de utilizadores.',
        ),
        who,
      );
      return;
    }
    const raw = req.get(USER_TOKEN_HEADER);
    const token = raw === undefined ? '' : bearerless(raw);
    if (token === '') {
      reject(
        'no user token',
        new UnauthorizedError(
          `O pedido não traz o token do utilizador no Autentica (cabeçalho ${USER_TOKEN_HEADER}).`,
        ),
        who,
      );
    }

    let claims;
    try {
      claims = await readPortalUserToken(token, {
        config: autentica,
        keys,
        logger,
        clientId: system.autenticaClientId,
      });
    } catch (error) {
      if (error instanceof TokenRejected) {
        reject(error.reason, new UnauthorizedError(INVALID_USER_TOKEN, { cause: error }), who);
      }
      throw error;
    }

    const principal: UserPrincipal = {
      kind: 'user',
      userId: claims.userId,
      roles: [],
      institutionId: claims.institutionId,
      portal: { systemId: system.systemId, systemName: system.systemName },
      expiresAt: claims.expiresAt,
    };
    req.principal = principal;
    next();
  };
}
