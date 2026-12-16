/**
 * A fake of the Keycloak Admin REST API (T6.2), served through an injected fetch: no
 * network, never the real realm. It knows only the reads group resolution makes, pages
 * every list by first and max as Keycloak does, and checks the bearer token it issued on
 * the client credentials grant.
 *
 * Every request is recorded (method and path with query), so tests can count reads.
 */
import type { KeycloakAdminConfig } from '../../src/modules/groups/keycloak-admin.js';

export interface FakeUser {
  id: string;
  enabled?: boolean;
  attributes?: Record<string, string[]>;
  /** For the lookup by e-mail (T9.1). */
  email?: string;
  firstName?: string;
  lastName?: string;
}

export interface FakeGroup {
  id: string;
  path: string;
  members?: string[];
  children?: string[];
}

export interface FakeRole {
  name: string;
  /** Users holding the role directly. */
  users?: string[];
  /** Groups holding the role directly. */
  groups?: string[];
}

export interface FakeClient {
  id: string;
  clientId: string;
  roles: FakeRole[];
}

export interface FakeRealm {
  clients: FakeClient[];
  users: FakeUser[];
  groups: FakeGroup[];
}

export const FAKE_KEYCLOAK_CONFIG: KeycloakAdminConfig = {
  baseUrl: 'http://keycloak.test',
  realm: 'gov',
  clientId: 'avisa-groups',
  clientSecret: 'avisa-groups-test-secret',
  timeoutMs: 5_000,
};

export interface FakeKeycloak {
  fetch: typeof fetch;
  realm: FakeRealm;
  /** GET requests to the Admin API, as path?query. */
  reads: string[];
  tokensIssued: number;
  /** While set, every Admin API read answers this status. */
  outage: number | undefined;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function page<T>(items: readonly T[], url: URL): T[] {
  const first = Number(url.searchParams.get('first') ?? '0');
  const max = Number(url.searchParams.get('max') ?? '100');
  return items.slice(first, first + max);
}

export function fakeKeycloak(
  realm: FakeRealm,
  config: KeycloakAdminConfig = FAKE_KEYCLOAK_CONFIG,
): FakeKeycloak {
  const tokenPath = `/realms/${config.realm}/protocol/openid-connect/token`;
  const adminPrefix = `/admin/realms/${config.realm}`;
  const issued = new Set<string>();

  const userById = (id: string) => realm.users.find((u) => u.id === id);
  const groupById = (id: string) => realm.groups.find((g) => g.id === id);
  const fullUser = (user: FakeUser, brief: boolean) => ({
    id: user.id,
    username: `user-${user.id}`,
    enabled: user.enabled ?? true,
    ...(user.email === undefined ? {} : { email: user.email }),
    ...(user.firstName === undefined ? {} : { firstName: user.firstName }),
    ...(user.lastName === undefined ? {} : { lastName: user.lastName }),
    ...(brief ? {} : { attributes: user.attributes ?? {} }),
  });
  const users = (ids: readonly string[] | undefined, url: URL) => {
    const brief = url.searchParams.get('briefRepresentation') !== 'false';
    const found = (ids ?? []).map(userById).filter((u): u is FakeUser => u !== undefined);
    return page(found, url).map((u) => fullUser(u, brief));
  };
  const groups = (ids: readonly string[] | undefined, url: URL) =>
    page(
      (ids ?? []).map(groupById).filter((g): g is FakeGroup => g !== undefined),
      url,
    ).map((g) => ({ id: g.id, name: g.path.split('/').at(-1), path: g.path }));

  const fake: FakeKeycloak = {
    realm,
    reads: [],
    tokensIssued: 0,
    outage: undefined,
    fetch: (input, init) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input : input.url,
      );
      if (!url.toString().startsWith(config.baseUrl)) {
        return Promise.resolve(json(404, { error: 'unknown host' }));
      }
      const method = init?.method ?? 'GET';

      if (url.pathname === tokenPath && method === 'POST') {
        const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
        if (
          form.get('grant_type') !== 'client_credentials' ||
          form.get('client_id') !== config.clientId ||
          form.get('client_secret') !== config.clientSecret
        ) {
          return Promise.resolve(json(401, { error: 'unauthorized_client' }));
        }
        fake.tokensIssued += 1;
        const token = `token-${String(fake.tokensIssued)}`;
        issued.add(token);
        return Promise.resolve(json(200, { access_token: token, expires_in: 300 }));
      }

      if (!url.pathname.startsWith(adminPrefix) || method !== 'GET') {
        return Promise.resolve(json(405, { error: 'not a read the fake knows' }));
      }
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      if (!issued.has(auth.replace(/^Bearer /, ''))) {
        return Promise.resolve(json(401, { error: 'HTTP 401 Unauthorized' }));
      }
      const path = url.pathname.slice(adminPrefix.length);
      fake.reads.push(`${path}${url.search}`);
      if (fake.outage !== undefined) return Promise.resolve(json(fake.outage, { error: 'down' }));

      const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
      if (parts.length === 1 && parts[0] === 'users') {
        // Keycloak: email with exact=true matches the whole address, case ignored; without
        // exact it is a substring search, which the fake refuses to imitate.
        const email = (url.searchParams.get('email') ?? '').toLowerCase();
        if (url.searchParams.get('exact') !== 'true' || email === '') {
          return Promise.resolve(json(400, { error: 'the fake only knows exact e-mail lookups' }));
        }
        const brief = url.searchParams.get('briefRepresentation') !== 'false';
        const found = realm.users.filter((u) => u.email?.toLowerCase() === email);
        return Promise.resolve(
          json(
            200,
            page(found, url).map((u) => fullUser(u, brief)),
          ),
        );
      }
      if (parts.length === 2 && parts[0] === 'users') {
        const user = userById(parts[1] ?? '');
        if (user === undefined) return Promise.resolve(json(404, { error: 'User not found' }));
        return Promise.resolve(json(200, fullUser(user, false)));
      }
      if (parts.length === 1 && parts[0] === 'clients') {
        const clientId = url.searchParams.get('clientId');
        return Promise.resolve(
          json(
            200,
            realm.clients
              .filter((c) => c.clientId === clientId)
              .map((c) => ({ id: c.id, clientId: c.clientId })),
          ),
        );
      }
      if (parts[0] === 'clients' && parts[2] === 'roles' && parts.length >= 4) {
        const client = realm.clients.find((c) => c.id === parts[1]);
        const role = client?.roles.find((r) => r.name === parts[3]);
        if (role === undefined) {
          return Promise.resolve(json(404, { error: 'Could not find role' }));
        }
        if (parts.length === 4) return Promise.resolve(json(200, { name: role.name }));
        if (parts[4] === 'users') return Promise.resolve(json(200, users(role.users, url)));
        if (parts[4] === 'groups') return Promise.resolve(json(200, groups(role.groups, url)));
      }
      if (parts[0] === 'groups' && parts.length === 3) {
        const group = groupById(parts[1] ?? '');
        if (group === undefined)
          return Promise.resolve(json(404, { error: 'Could not find group' }));
        if (parts[2] === 'members') return Promise.resolve(json(200, users(group.members, url)));
        if (parts[2] === 'children') return Promise.resolve(json(200, groups(group.children, url)));
      }
      return Promise.resolve(json(404, { error: 'unknown path' }));
    },
  };
  return fake;
}
