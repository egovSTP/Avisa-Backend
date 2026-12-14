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
}

/** A person using Avisa-Frontend, with their own Autentica token. */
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
