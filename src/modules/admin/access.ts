/**
 * Who may use the admin API (T4.1), and what they may see.
 *
 * Two profiles, from the session's roles (role names from config, AUTH_ROLE_*):
 *   admin                 INIC administrators: every institution, every write.
 *   institution-manager   one institution (the InstitutionId claim): reads its own
 *                         systems, notifications and templates, and writes its own
 *                         systems' templates. Never senders, limits or keys.
 * A person with both roles is an admin. The CLI acts as profile "cli", with an admin's
 * reach.
 *
 * The scope goes down to the repositories: every query for a manager carries their
 * institution id in its WHERE clause, so another institution's rows are never read, and
 * the answer is 404, not 403, with no hint they exist.
 */
import type { RequestHandler, Response } from 'express';
import type { RoleConfig } from '../../auth/config.js';
import { principalOf } from '../../auth/principal.js';
import { ForbiddenError } from '../../http/errors.js';

export type AdminProfile = 'admin' | 'institution-manager' | 'cli';

export interface AdminActor {
  /** Autentica sub, or cli:<user> for the CLI. */
  sub: string;
  profile: AdminProfile;
  /** The manager's institution; null for an admin and the CLI. */
  institutionId: string | null;
  /** The person's own e-mail from Autentica (test sends); never from a request. */
  email: string | null;
  /** Their name from Autentica, recorded on a dashboard send (T9.1); null for the CLI. */
  name: string | null;
  requestId: string | null;
}

/** What a query may see: one institution, or (null) all of them. */
export interface Scope {
  institutionId: string | null;
}

export const ALL_INSTITUTIONS: Scope = { institutionId: null };

export function scopeOf(actor: AdminActor): Scope {
  return { institutionId: actor.profile === 'institution-manager' ? actor.institutionId : null };
}

export function isAdmin(actor: AdminActor): boolean {
  return actor.profile !== 'institution-manager';
}

declare module 'express-serve-static-core' {
  interface Locals {
    adminActor?: AdminActor;
  }
}

/** The actor for a person with these roles, or undefined without either profile. */
export function actorFor(
  principal: { userId: string; roles: readonly string[]; institutionId: string | undefined },
  roles: RoleConfig,
  extra: { email: string | null; name: string | null; requestId: string | null },
): AdminActor | undefined {
  if (principal.roles.includes(roles.admin)) {
    return { sub: principal.userId, profile: 'admin', institutionId: null, ...extra };
  }
  if (principal.roles.includes(roles.institutionManager) && principal.institutionId !== undefined) {
    return {
      sub: principal.userId,
      profile: 'institution-manager',
      institutionId: principal.institutionId,
      ...extra,
    };
  }
  return undefined;
}

/** Refused to a manager whose institution Avisa does not know, or knows as inactive. */
export const UNKNOWN_INSTITUTION_DETAIL =
  'A sua instituição não está registada ou não está ativa no Avisa. Peça à administração do INIC que a verifique.';

export interface DashboardProfileOptions {
  /**
   * Whether Avisa knows the institution (synced from Autentica) and it is active. A
   * manager is only one for such an institution: a token can name any id.
   */
  institutionActive?: (id: string) => Promise<boolean>;
}

/**
 * For every /admin route: an admin, or a manager of an active institution Avisa knows.
 */
export function requireDashboardProfile(
  roles: RoleConfig,
  options: DashboardProfileOptions = {},
): RequestHandler {
  return async (req, res, next) => {
    const principal = principalOf(req);
    if (principal.kind !== 'user') {
      throw new ForbiddenError('Esta operação está reservada a utilizadores.');
    }
    const actor = actorFor(principal, roles, {
      email: principal.email ?? null,
      name: principal.name ?? null,
      requestId: typeof res.locals.requestId === 'string' ? res.locals.requestId : null,
    });
    if (actor === undefined) {
      throw new ForbiddenError(
        'Esta operação está reservada aos administradores do Avisa e aos gestores de instituição.',
      );
    }
    if (
      actor.institutionId !== null &&
      options.institutionActive !== undefined &&
      !(await options.institutionActive(actor.institutionId))
    ) {
      throw new ForbiddenError(UNKNOWN_INSTITUTION_DETAIL);
    }
    res.locals.adminActor = actor;
    next();
  };
}

/** After requireDashboardProfile: only admins (senders, limits, keys, institutions). */
export function adminOnly(): RequestHandler {
  return (_req, res, next) => {
    if (!isAdmin(actorOf(res))) {
      throw new ForbiddenError('Esta operação está reservada aos administradores do Avisa.');
    }
    next();
  };
}

export function actorOf(res: Pick<Response, 'locals'>): AdminActor {
  const actor = res.locals.adminActor;
  if (actor === undefined) throw new Error('requireDashboardProfile() did not run');
  return actor;
}
