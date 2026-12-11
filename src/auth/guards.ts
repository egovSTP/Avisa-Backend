/**
 * Route guards: run after an authenticator, refuse with 403 when the principal is not
 * the kind (or does not have the role) the route needs. No principal at all means the
 * route was mounted without an authenticator: 401, never a pass.
 */
import type { Request, RequestHandler } from 'express';
import { ForbiddenError } from '../http/errors.js';
import type { RoleConfig } from './config.js';
import { principalOf, type UserPrincipal } from './principal.js';

function userOf(req: Request): UserPrincipal {
  const principal = principalOf(req);
  if (principal.kind !== 'user') {
    throw new ForbiddenError('Esta operação está reservada a utilizadores.');
  }
  return principal;
}

/** /notifications: a State system with its own token. */
export function requireSystem(): RequestHandler {
  return (req, _res, next) => {
    if (principalOf(req).kind !== 'system') {
      throw new ForbiddenError('Esta operação está reservada a sistemas registados no Avisa.');
    }
    next();
  };
}

/** /me: a person (their inbox); identity is req.principal.userId. */
export function requireUser(): RequestHandler {
  return (req, _res, next) => {
    userOf(req);
    next();
  };
}

/** /admin: INIC administrators. */
export function requireAdmin(roles: RoleConfig): RequestHandler {
  return (req, _res, next) => {
    if (!userOf(req).roles.includes(roles.admin)) {
      throw new ForbiddenError('Esta operação está reservada aos administradores do Avisa.');
    }
    next();
  };
}

/**
 * /admin, scoped to one institution: the manager role and an institution claim. The
 * route must then limit itself to principal.institutionId.
 */
export function requireInstitutionManager(roles: RoleConfig): RequestHandler {
  return (req, _res, next) => {
    const user = userOf(req);
    if (!user.roles.includes(roles.institutionManager) || user.institutionId === undefined) {
      throw new ForbiddenError('Esta operação está reservada aos gestores da instituição.');
    }
    next();
  };
}
