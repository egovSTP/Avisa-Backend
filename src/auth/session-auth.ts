/**
 * sessionAuth: the `frontend` access (ADR 0006). People using Avisa-Frontend are
 * authenticated by the session cookie Avisa set at login (src/modules/auth); their
 * identity, roles and institution are the session's, read from Autentica's tokens at
 * login. State-changing requests also pass the CSRF check (./csrf.ts).
 */
import type { RequestHandler } from 'express';
import { ServiceUnavailableError, UnauthorizedError } from '../http/errors.js';
import type { Logger } from '../logging/logger.js';
import type { SessionRepository } from '../modules/auth/repository.js';
import { crossSiteError, crossSiteReason } from './csrf.js';
import type { UserPrincipal } from './principal.js';
import { COOKIE_ATTRIBUTES, readCookie, SESSION_COOKIE, sessionKey } from './session-cookies.js';

export const NO_SESSION_DETAIL = 'A sessão não existe ou expirou. Inicie sessão novamente.';

export interface SessionAuthOptions {
  sessions: SessionRepository;
  frontendOrigin: string;
  logger: Logger;
}

export function sessionAuth(options: SessionAuthOptions): RequestHandler {
  const { sessions, frontendOrigin, logger } = options;

  return async (req, res, next) => {
    const crossSite = crossSiteReason(req, frontendOrigin);
    if (crossSite !== undefined) {
      logger.info('request refused', { via: 'session', reason: crossSite });
      throw crossSiteError();
    }
    const cookie = readCookie(req, SESSION_COOKIE);
    const id = sessionKey(cookie);
    const session = id === undefined ? undefined : await sessions.touch(id);
    if (session === undefined) {
      if (cookie !== undefined) res.clearCookie(SESSION_COOKIE, COOKIE_ATTRIBUTES);
      logger.info('authentication rejected', {
        via: 'session',
        reason: cookie === undefined ? 'no session cookie' : 'no live session',
      });
      throw new UnauthorizedError(NO_SESSION_DETAIL);
    }
    const principal: UserPrincipal = {
      kind: 'user',
      userId: session.sub,
      roles: session.roles,
      institutionId: session.institutionId ?? undefined,
      email: session.email,
    };
    req.principal = principal;
    next();
  };
}

/** The `frontend` access when the login is not configured: nobody can have a session. */
export function loginNotConfigured(): RequestHandler {
  return () => {
    throw new ServiceUnavailableError('O início de sessão no Avisa não está configurado.');
  };
}
