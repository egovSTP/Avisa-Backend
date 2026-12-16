/**
 * The Keycloak Admin REST API of Autentica's realm, read only (T6.2): what group
 * recipients need to find the people holding a client role, and (T9.1) a person found by
 * their exact e-mail address for a dashboard send.
 *
 * Avisa signs in with its own confidential client (client credentials, service account
 * only; never Autentica's iam-portal-admin), whose service account holds only the
 * read-only realm-management roles view-users and view-clients (docs/autentica-groups.md).
 * This module only ever sends GET to the Admin API.
 *
 * The token is reused until shortly before it expires, and fetched again once if the
 * Admin API refuses it (roles granted after a token was issued only apply to a new one).
 *
 * Nothing secret is logged or put in an error message: not the token, the client secret,
 * nor the response bodies (they hold people's names and e-mail addresses).
 */
import { z } from 'zod';
import type { Env } from '../../config/env.js';

export interface KeycloakAdminConfig {
  /** Keycloak's base URL, e.g. https://autentica.gov.st (no /realms, no /admin). */
  baseUrl: string;
  realm: string;
  clientId: string;
  clientSecret: string;
  timeoutMs: number;
}

/** Splits an issuer (https://host/realms/gov) into Keycloak's base URL and the realm. */
export function splitIssuer(issuer: string): { baseUrl: string; realm: string } | null {
  const match = /^(https?:\/\/.+?)\/realms\/([^/]+)\/*$/.exec(issuer);
  if (match === null) return null;
  return { baseUrl: match[1] ?? '', realm: decodeURIComponent(match[2] ?? '') };
}

/**
 * The configuration from the environment, or null when AUTENTICA_ADMIN_CLIENT_ID and
 * AUTENTICA_ADMIN_CLIENT_SECRET are not set (the environment schema requires both or none).
 */
export function keycloakAdminConfigFromEnv(env: Env): KeycloakAdminConfig | null {
  const { AUTENTICA_ADMIN_CLIENT_ID: clientId, AUTENTICA_ADMIN_CLIENT_SECRET: clientSecret } = env;
  if (clientId === undefined || clientSecret === undefined) return null;
  const issuer = splitIssuer(env.AUTENTICA_ISSUER);
  if (issuer === null) {
    throw new Error('AUTENTICA_ISSUER is not a Keycloak realm URL (…/realms/<realm>)');
  }
  return {
    baseUrl: (env.AUTENTICA_ADMIN_URL ?? issuer.baseUrl).replace(/\/+$/, ''),
    realm: issuer.realm,
    clientId,
    clientSecret,
    timeoutMs: env.AUTENTICA_ADMIN_TIMEOUT_SECONDS * 1_000,
  };
}

/** The Admin API could not be read; reason is safe to log (no secret, no body). */
export class KeycloakAdminError extends Error {
  constructor(
    readonly reason: string,
    options?: { cause?: unknown },
  ) {
    super(`Keycloak Admin API: ${reason}`, options);
    this.name = 'KeycloakAdminError';
  }
}

/** A user as the Admin API lists them (full representation: with attributes). */
export interface KeycloakUser {
  id: string;
  enabled: boolean;
  attributes?: Record<string, string[]> | null;
}

export interface KeycloakGroup {
  id: string;
  path?: string;
}

/** The reads group resolution needs. Lists are paged: first (0-based) and max. */
export interface KeycloakAdminApi {
  /** The internal id of the client with this clientId; null when there is none. */
  findClient(clientId: string): Promise<{ id: string } | null>;
  /** Whether the client has this role. */
  hasClientRole(clientUuid: string, role: string): Promise<boolean>;
  /** Users holding the client role directly (not through a group). */
  clientRoleUsers(
    clientUuid: string,
    role: string,
    page: { first: number; max: number },
  ): Promise<KeycloakUser[]>;
  /** Groups holding the client role directly. */
  clientRoleGroups(
    clientUuid: string,
    role: string,
    page: { first: number; max: number },
  ): Promise<KeycloakGroup[]>;
  /** A group's direct subgroups. */
  groupChildren(groupId: string, page: { first: number; max: number }): Promise<KeycloakGroup[]>;
  /** A group's direct members. */
  groupMembers(groupId: string, page: { first: number; max: number }): Promise<KeycloakUser[]>;
}

/** A person as found by e-mail (T9.1): their id and name, for a masked confirmation. */
export interface KeycloakPerson {
  id: string;
  enabled: boolean;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  /** For the institution rule (membership.ts): a manager finds only their own people. */
  attributes: Record<string, string[]> | null;
}

/** People by exact e-mail address (T9.1, ADR 0011). */
export interface KeycloakPeopleApi {
  /** Users whose e-mail is exactly this one (case ignored); usually none or one. */
  usersByEmail(email: string): Promise<KeycloakPerson[]>;
  /** The user with this id (sub), or null (T9.2: a confidential message's recipient). */
  userById(id: string): Promise<KeycloakPerson | null>;
}

const tokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive().optional(),
});

const userSchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean().optional(),
  attributes: z.record(z.string(), z.array(z.string())).nullish(),
});

const personSchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean().optional(),
  email: z.string().nullish(),
  firstName: z.string().nullish(),
  lastName: z.string().nullish(),
  attributes: z.record(z.string(), z.array(z.string())).nullish(),
});

const groupSchema = z.object({ id: z.string().min(1), path: z.string().optional() });
const clientSchema = z.object({ id: z.string().min(1), clientId: z.string() });

type Fetch = typeof fetch;
type Query = Record<string, string | number | boolean>;

export function keycloakAdminClient(
  config: KeycloakAdminConfig,
  options: { fetch?: Fetch; now?: () => number } = {},
): KeycloakAdminApi & KeycloakPeopleApi {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const realm = encodeURIComponent(config.realm);
  const adminBase = `${config.baseUrl}/admin/realms/${realm}`;
  const tokenUrl = `${config.baseUrl}/realms/${realm}/protocol/openid-connect/token`;
  let token: { value: string; renewAt: number } | undefined;
  let pending: Promise<string> | undefined;

  async function call(url: string, init: RequestInit, what: string): Promise<Response> {
    try {
      return await doFetch(url, { ...init, signal: AbortSignal.timeout(config.timeoutMs) });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new KeycloakAdminError(timedOut ? `${what} timed out` : `${what} unreachable`, {
        cause: error,
      });
    }
  }

  async function fetchToken(): Promise<string> {
    const response = await call(
      tokenUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: config.clientId,
          client_secret: config.clientSecret,
        }).toString(),
      },
      'token endpoint',
    );
    if (!response.ok) {
      throw new KeycloakAdminError(`token endpoint answered ${String(response.status)}`);
    }
    const parsed = tokenSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new KeycloakAdminError('token endpoint gave no access token');
    // Renew 30 s early (or after 60 s when no lifetime is given).
    const lifetimeMs = (parsed.data.expires_in ?? 90) * 1_000;
    token = { value: parsed.data.access_token, renewAt: now() + Math.max(lifetimeMs - 30_000, 0) };
    return token.value;
  }

  /** One token request at a time, however many reads need one. */
  function accessToken(): Promise<string> {
    if (token !== undefined && now() < token.renewAt) return Promise.resolve(token.value);
    pending ??= fetchToken().finally(() => {
      pending = undefined;
    });
    return pending;
  }

  /** GET on the Admin API: the parsed JSON, or null for 404. */
  async function get(path: string, query: Query, what: string): Promise<unknown> {
    const url = new URL(`${adminBase}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    for (let attempt = 1; ; attempt += 1) {
      const used = await accessToken();
      const response = await call(
        url.toString(),
        { headers: { Authorization: `Bearer ${used}`, Accept: 'application/json' } },
        what,
      );
      if ((response.status === 401 || response.status === 403) && attempt === 1) {
        // Expired, revoked, or issued before a role was granted: one more try with a new one.
        if (token?.value === used) token = undefined;
        continue;
      }
      if (response.status === 404) return null;
      if (!response.ok) throw new KeycloakAdminError(`${what} answered ${String(response.status)}`);
      const body: unknown = await response.json().catch(() => undefined);
      if (body === undefined) throw new KeycloakAdminError(`${what} did not answer JSON`);
      return body;
    }
  }

  function list<T>(body: unknown, schema: z.ZodType<T>, what: string): T[] {
    if (body === null) throw new KeycloakAdminError(`${what} not found`);
    const parsed = z.array(schema).safeParse(body);
    if (!parsed.success) throw new KeycloakAdminError(`${what} is not a list as documented`);
    return parsed.data;
  }

  const users = (body: unknown, what: string): KeycloakUser[] =>
    list(body, userSchema, what).map((user) => ({
      id: user.id,
      // A user listed without the flag is not taken as enabled.
      enabled: user.enabled === true,
      attributes: user.attributes ?? null,
    }));

  const clientRolePath = (clientUuid: string, role: string) =>
    `/clients/${encodeURIComponent(clientUuid)}/roles/${encodeURIComponent(role)}`;

  return {
    async findClient(clientId) {
      const body = await get('/clients', { clientId, search: false }, 'client lookup');
      const found = list(body, clientSchema, 'client lookup').find((c) => c.clientId === clientId);
      return found === undefined ? null : { id: found.id };
    },

    async hasClientRole(clientUuid, role) {
      const body = await get(clientRolePath(clientUuid, role), {}, 'client role');
      return body !== null;
    },

    async clientRoleUsers(clientUuid, role, page) {
      const what = 'client role users';
      const body = await get(
        `${clientRolePath(clientUuid, role)}/users`,
        { ...page, briefRepresentation: false },
        what,
      );
      return users(body, what);
    },

    async clientRoleGroups(clientUuid, role, page) {
      const what = 'client role groups';
      const body = await get(
        `${clientRolePath(clientUuid, role)}/groups`,
        { ...page, briefRepresentation: true },
        what,
      );
      return list(body, groupSchema, what);
    },

    async groupChildren(groupId, page) {
      const what = 'group children';
      const body = await get(
        `/groups/${encodeURIComponent(groupId)}/children`,
        { ...page, briefRepresentation: true },
        what,
      );
      return list(body, groupSchema, what);
    },

    async userById(id) {
      const what = 'user by id';
      const body = await get(`/users/${encodeURIComponent(id)}`, {}, what);
      if (body === null) return null;
      const parsed = personSchema.safeParse(body);
      if (!parsed.success) throw new KeycloakAdminError(`${what} is not a user as documented`);
      const user = parsed.data;
      return {
        id: user.id,
        enabled: user.enabled === true,
        email: user.email ?? null,
        firstName: user.firstName ?? null,
        lastName: user.lastName ?? null,
        attributes: user.attributes ?? null,
      };
    },

    async usersByEmail(email) {
      const what = 'users by e-mail';
      // exact=true: Keycloak matches the whole address, not a substring. The address is in
      // the query, never in an error or a log line.
      const body = await get(
        '/users',
        // Full representation: the institution attribute is needed.
        { email, exact: true, briefRepresentation: false, first: 0, max: 5 },
        what,
      );
      const wanted = email.toLowerCase();
      return list(body, personSchema, what)
        .filter((user) => user.email?.toLowerCase() === wanted)
        .map((user) => ({
          id: user.id,
          enabled: user.enabled === true,
          email: user.email ?? null,
          firstName: user.firstName ?? null,
          lastName: user.lastName ?? null,
          attributes: user.attributes ?? null,
        }));
    },

    async groupMembers(groupId, page) {
      const what = 'group members';
      const body = await get(
        `/groups/${encodeURIComponent(groupId)}/members`,
        { ...page, briefRepresentation: false },
        what,
      );
      return users(body, what);
    },
  };
}
