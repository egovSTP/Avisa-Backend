/**
 * Who is calling, as established by the authenticators (api-key-auth.ts,
 * autentica-auth.ts). Handlers read it from req.principal and nowhere else: never
 * from the body or query.
 */
import type { Request } from 'express';
import { UnauthorizedError } from '../http/errors.js';

/** A State system on the exposed API, identified by its API key. */
export interface SystemPrincipal {
  kind: 'system';
  systemId: string;
  /** The system's slug, for logs. */
  systemName: string;
  institutionId: string;
  /** Which of the system's keys was used (public prefix), for logs and audit. */
  apiKeyPrefix: string;
  /** The system's portal client in Autentica, when it has one (T6.2, T6.3). */
  autenticaClientId?: string;
}

/** A person: on Avisa-Frontend with their session, or through a State portal on /me. */
export interface UserPrincipal {
  kind: 'user';
  /** Autentica (Keycloak) subject. */
  userId: string;
  roles: readonly string[];
  /** From the institution claim, when the token carries one. */
  institutionId: string | undefined;
  /**
   * The person's own e-mail from Autentica, when the session has it: the only place an
   * admin test send may go (T4.1). Never taken from a request.
   */
  email?: string | null;
  /**
   * The person's name from Autentica, when the session has it: recorded on what they send
   * from the dashboard (T9.1). Never taken from a request.
   */
  name?: string | null;
  /**
   * Set when a State portal acts for the person (T6.3, ADR 0004): the portal's system,
   * authenticated by its API key, and the person by the Autentica token issued to that
   * system's client. The person then sees only what that system sent them. Absent for
   * Avisa-Frontend's session.
   */
  portal?: { systemId: string; systemName: string };
  /**
   * When the credential stops being valid: the portal token's exp, or the session's idle
   * or absolute deadline as of this request, whichever comes first. A long-lived
   * response (the inbox stream, T6.4) ends then, so the client comes back with a fresh
   * credential.
   */
  expiresAt?: Date;
  /**
   * The session row's key (SHA-256 of the cookie, never the cookie) for Avisa-Frontend:
   * lets a long-lived response notice that the session was ended (logout). Never logged.
   */
  sessionKey?: string;
}

export type Principal = SystemPrincipal | UserPrincipal;

declare module 'express-serve-static-core' {
  interface Request {
    /** Set by the authenticators; absent only on the public routes (/health, /openapi.json). */
    principal?: Principal;
  }
}

/** The request's principal; a route mounted without an authenticator fails closed. */
export function principalOf(req: Request): Principal {
  if (req.principal === undefined) {
    throw new UnauthorizedError('O pedido não está autenticado.');
  }
  return req.principal;
}
