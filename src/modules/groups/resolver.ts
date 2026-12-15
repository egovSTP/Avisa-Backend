/**
 * Group recipients (T6.2): who a group is, by Autentica's model.
 *
 * A system is a Keycloak client registered in Autentica and its profiles are client
 * roles. Institution admins give a role to people directly or to groups (/Portal/<CODE>/…
 * and the AD groups /Instituicoes/GOV-<CODE>-<Function>); a group's role reaches the
 * members of its subgroups too. So the members of (client, role, institution) are:
 *
 *   the users holding the role directly
 *   + the members of every group holding it, and of all their subgroups,
 *   keeping only enabled users who belong to the institution (membership.ts).
 *
 * Every list is read page by page to the end. Composite roles are not followed: Autentica
 * gives client roles directly, never through a composite.
 *
 * The result (user ids only, sorted) is cached per (client, role, institution) for
 * cacheTtlMs in this process, and concurrent resolutions of the same group share one
 * reading. Failures are not cached. Nothing here is stored in the database: the inbox
 * items are the record of who received a group notification.
 */
import type { KeycloakAdminApi, KeycloakUser } from './keycloak-admin.js';
import { KeycloakAdminError } from './keycloak-admin.js';
import { userBelongsToInstitution } from './membership.js';

export interface GroupRef {
  /** The clientId of the system's Keycloak client. */
  clientId: string;
  /** A client role of that client. */
  role: string;
  /** The institution whose people are meant. */
  institutionId: string;
}

export type GroupResolution =
  /** The members' Autentica ids (Keycloak user ids), sorted; may be empty. */
  | { kind: 'members'; userIds: string[] }
  /** No Keycloak client has this clientId. */
  | { kind: 'client-not-found' }
  /** The client has no such role. */
  | { kind: 'role-not-found' };

export interface GroupResolver {
  /** Throws KeycloakAdminError when Keycloak cannot be read: worth retrying. */
  resolve(group: GroupRef): Promise<GroupResolution>;
}

export interface GroupResolverOptions {
  api: KeycloakAdminApi;
  /** The Keycloak user attribute with the institution id (Autentica's INSTITUTION_CLAIM). */
  institutionAttribute: string;
  /** How long a resolution is reused; 0 turns the cache off. */
  cacheTtlMs: number;
  /** Page size of every list read. */
  pageSize?: number;
  now?: () => number;
}

export const DEFAULT_PAGE_SIZE = 100;
/** Runaway guards: far beyond the State's people and groups. */
const MAX_PAGES = 2_000;
const MAX_GROUPS = 20_000;

/** Every item of a paged list, read to the end (a short page is the last). */
async function readAll<T>(
  pageSize: number,
  read: (page: { first: number; max: number }) => Promise<T[]>,
): Promise<T[]> {
  const items: T[] = [];
  for (let index = 0; ; index += 1) {
    if (index >= MAX_PAGES) throw new KeycloakAdminError('too many pages');
    const page = await read({ first: index * pageSize, max: pageSize });
    items.push(...page);
    if (page.length < pageSize) return items;
  }
}

export function groupResolver(options: GroupResolverOptions): GroupResolver {
  const { api, institutionAttribute, cacheTtlMs } = options;
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { expiresAt: number; value: Promise<GroupResolution> }>();

  async function read(group: GroupRef): Promise<GroupResolution> {
    const client = await api.findClient(group.clientId);
    if (client === null) return { kind: 'client-not-found' };
    if (!(await api.hasClientRole(client.id, group.role))) return { kind: 'role-not-found' };

    const candidates = new Map<string, KeycloakUser>();
    const add = (users: readonly KeycloakUser[]) => {
      for (const user of users) candidates.set(user.id, user);
    };

    add(await readAll(pageSize, (page) => api.clientRoleUsers(client.id, group.role, page)));

    // Groups holding the role, then their subgroups, breadth first; each group once.
    const queue = await readAll(pageSize, (page) =>
      api.clientRoleGroups(client.id, group.role, page),
    );
    const seen = new Set<string>();
    while (queue.length > 0) {
      const next = queue.shift();
      if (next === undefined || seen.has(next.id)) continue;
      seen.add(next.id);
      if (seen.size > MAX_GROUPS) throw new KeycloakAdminError('too many groups');
      add(await readAll(pageSize, (page) => api.groupMembers(next.id, page)));
      queue.push(...(await readAll(pageSize, (page) => api.groupChildren(next.id, page))));
    }

    const userIds = [...candidates.values()]
      .filter(
        (user) =>
          user.enabled && userBelongsToInstitution(user, group.institutionId, institutionAttribute),
      )
      .map((user) => user.id)
      .sort();
    return { kind: 'members', userIds };
  }

  return {
    resolve(group) {
      if (cacheTtlMs <= 0) return read(group);
      const key = JSON.stringify([group.clientId, group.role, group.institutionId]);
      const at = now();
      const cached = cache.get(key);
      if (cached !== undefined && cached.expiresAt > at) return cached.value;

      for (const [k, entry] of cache) if (entry.expiresAt <= at) cache.delete(k);
      const value = read(group);
      const entry = { expiresAt: at + cacheTtlMs, value };
      cache.set(key, entry);
      // A failure is not kept: the next try reads Keycloak again.
      value.catch(() => {
        if (cache.get(key) === entry) cache.delete(key);
      });
      return value;
    },
  };
}
