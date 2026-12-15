import { describe, expect, it } from '@jest/globals';
import {
  FAKE_KEYCLOAK_CONFIG,
  fakeKeycloak,
  type FakeRealm,
} from '../../../tests/support/keycloak-admin-fake.js';
import { KeycloakAdminError, keycloakAdminClient, splitIssuer } from './keycloak-admin.js';
import { groupResolver, type GroupRef } from './resolver.js';

const DGRN = 'dgrn';
const BISTP = 'bistp';

const of = (institution: string | string[]) => ({
  institutionId: Array.isArray(institution) ? institution : [institution],
});

/**
 * GovPay's Keycloak client, role "gestor":
 * - held directly by u-direct (DGRN), u-other (BISTP), u-two (DGRN and BISTP), u-off
 *   (DGRN, disabled) and u-none (no institution attribute: a service account);
 * - held by /Portal/DGRN/Gestores (member u-group), whose subgroup Tesouraria has
 *   u-sub, whose own subgroup Caixa has u-deep;
 * - held by /Instituicoes/GOV-DGRN-Financas (members u-ad and u-direct again).
 * Role "auditor" exists and nobody holds it.
 */
function realm(): FakeRealm {
  return {
    clients: [
      {
        id: 'uuid-govpay',
        clientId: 'govpay',
        roles: [
          {
            name: 'gestor',
            users: ['u-direct', 'u-other', 'u-two', 'u-off', 'u-none'],
            groups: ['g-gestores', 'g-ad'],
          },
          { name: 'auditor' },
        ],
      },
    ],
    users: [
      { id: 'u-direct', attributes: of(DGRN) },
      { id: 'u-other', attributes: of(BISTP) },
      { id: 'u-two', attributes: of([DGRN, BISTP]) },
      { id: 'u-off', enabled: false, attributes: of(DGRN) },
      { id: 'u-none' },
      { id: 'u-group', attributes: of(DGRN) },
      { id: 'u-sub', attributes: of(DGRN) },
      { id: 'u-deep', attributes: of(DGRN) },
      { id: 'u-ad', attributes: of(DGRN) },
      { id: 'u-bistp-sub', attributes: of(BISTP) },
    ],
    groups: [
      {
        id: 'g-gestores',
        path: '/Portal/DGRN/Gestores',
        members: ['u-group'],
        children: ['g-tes'],
      },
      {
        id: 'g-tes',
        path: '/Portal/DGRN/Gestores/Tesouraria',
        members: ['u-sub', 'u-bistp-sub'],
        children: ['g-caixa'],
      },
      { id: 'g-caixa', path: '/Portal/DGRN/Gestores/Tesouraria/Caixa', members: ['u-deep'] },
      { id: 'g-ad', path: '/Instituicoes/GOV-DGRN-Financas', members: ['u-ad', 'u-direct'] },
    ],
  };
}

const gestores: GroupRef = { clientId: 'govpay', role: 'gestor', institutionId: DGRN };

function setup(options: { realm?: FakeRealm; cacheTtlMs?: number; pageSize?: number } = {}) {
  const keycloak = fakeKeycloak(options.realm ?? realm());
  let clock = 1_000_000;
  const api = keycloakAdminClient(FAKE_KEYCLOAK_CONFIG, {
    fetch: keycloak.fetch,
    now: () => clock,
  });
  const resolver = groupResolver({
    api,
    institutionAttribute: 'institutionId',
    cacheTtlMs: options.cacheTtlMs ?? 0,
    now: () => clock,
    ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
  });
  return {
    keycloak,
    resolver,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('group resolution', () => {
  it('finds the role held directly and through groups and subgroups, at any depth', async () => {
    const { resolver } = setup();

    await expect(resolver.resolve(gestores)).resolves.toEqual({
      kind: 'members',
      userIds: ['u-ad', 'u-deep', 'u-direct', 'u-group', 'u-sub'],
    });
  });

  it('leaves out people of another institution, with several institutions, or none', async () => {
    const { resolver } = setup();

    const result = await resolver.resolve(gestores);

    const members = result.kind === 'members' ? result.userIds : [];
    for (const left of ['u-other', 'u-two', 'u-none', 'u-bistp-sub']) {
      expect(members).not.toContain(left);
    }
    // The same role, for the other institution: only its own people.
    await expect(resolver.resolve({ ...gestores, institutionId: BISTP })).resolves.toEqual({
      kind: 'members',
      userIds: ['u-bistp-sub', 'u-other'],
    });
  });

  it('leaves out disabled users', async () => {
    const { resolver } = setup();

    const result = await resolver.resolve(gestores);

    expect(result.kind === 'members' ? result.userIds : []).not.toContain('u-off');
  });

  it('lists each person once, however many ways they hold the role', async () => {
    const { resolver } = setup();

    const result = await resolver.resolve(gestores);

    const members = result.kind === 'members' ? result.userIds : [];
    expect(new Set(members).size).toBe(members.length);
  });

  it('reports an unknown role, and an unknown client', async () => {
    const { resolver } = setup();

    await expect(resolver.resolve({ ...gestores, role: 'tesoureiro' })).resolves.toEqual({
      kind: 'role-not-found',
    });
    await expect(resolver.resolve({ ...gestores, clientId: 'sigef' })).resolves.toEqual({
      kind: 'client-not-found',
    });
  });

  it('gives an empty list for a role nobody in the institution holds', async () => {
    const { resolver } = setup();

    await expect(resolver.resolve({ ...gestores, role: 'auditor' })).resolves.toEqual({
      kind: 'members',
      userIds: [],
    });
  });

  it('follows each group once, even when the group tree loops', async () => {
    const looped = realm();
    const caixa = looped.groups.find((g) => g.id === 'g-caixa');
    if (caixa !== undefined) caixa.children = ['g-gestores'];
    const { resolver, keycloak } = setup({ realm: looped });

    await expect(resolver.resolve(gestores)).resolves.toMatchObject({ kind: 'members' });
    expect(keycloak.reads.filter((r) => r.startsWith('/groups/g-gestores/members'))).toHaveLength(
      1,
    );
  });
});

describe('paging', () => {
  it('reads every page of every list, to the short page', async () => {
    const big = realm();
    const direct = Array.from({ length: 7 }, (_, i) => `u-page-${String(i)}`);
    const members = Array.from({ length: 5 }, (_, i) => `u-gpage-${String(i)}`);
    big.users.push(...[...direct, ...members].map((id) => ({ id, attributes: of(DGRN) })));
    const role = big.clients[0]?.roles[0];
    role?.users?.push(...direct);
    const extraGroups = Array.from({ length: 3 }, (_, i) => `g-extra-${String(i)}`);
    for (const id of extraGroups) big.groups.push({ id, path: `/Portal/DGRN/${id}`, members: [] });
    role?.groups?.push(...extraGroups);
    const tes = big.groups.find((g) => g.id === 'g-tes');
    tes?.members?.push(...members);
    const { resolver, keycloak } = setup({ realm: big, pageSize: 2 });

    const result = await resolver.resolve(gestores);

    const userIds = result.kind === 'members' ? result.userIds : [];
    expect(userIds).toEqual(expect.arrayContaining([...direct, ...members, 'u-deep', 'u-ad']));
    expect(userIds).toHaveLength(5 + direct.length + members.length);
    // 12 direct holders in pages of 2: 6 full pages and an empty one.
    const userPages = keycloak.reads.filter((r) =>
      r.startsWith('/clients/uuid-govpay/roles/gestor/users'),
    );
    expect(userPages).toHaveLength(7);
    expect(userPages.at(-1)).toContain('first=12');
    // 5 groups hold the role: 2 + 2 + 1.
    expect(
      keycloak.reads.filter((r) => r.startsWith('/clients/uuid-govpay/roles/gestor/groups')),
    ).toHaveLength(3);
    // Tesouraria has 7 members: 2 + 2 + 2 + 1.
    expect(keycloak.reads.filter((r) => r.startsWith('/groups/g-tes/members'))).toHaveLength(4);
  });
});

describe('cache', () => {
  it('reuses a resolution per (client, role, institution) until it expires', async () => {
    const { resolver, keycloak, advance } = setup({ cacheTtlMs: 300_000 });

    const first = await resolver.resolve(gestores);
    const reads = keycloak.reads.length;
    await expect(resolver.resolve(gestores)).resolves.toEqual(first);
    expect(keycloak.reads).toHaveLength(reads);

    // Another institution, or another role, is another entry.
    await resolver.resolve({ ...gestores, institutionId: BISTP });
    expect(keycloak.reads.length).toBeGreaterThan(reads);
    const afterOther = keycloak.reads.length;

    // A member added in Autentica shows once the entry expires.
    keycloak.realm.users.push({ id: 'u-new', attributes: of(DGRN) });
    keycloak.realm.clients[0]?.roles[0]?.users?.push('u-new');
    advance(299_000);
    await expect(resolver.resolve(gestores)).resolves.toEqual(first);
    expect(keycloak.reads).toHaveLength(afterOther);
    advance(2_000);
    const fresh = await resolver.resolve(gestores);
    expect(fresh.kind === 'members' ? fresh.userIds : []).toContain('u-new');
    expect(keycloak.reads.length).toBeGreaterThan(afterOther);
  });

  it('shares one reading between concurrent resolutions', async () => {
    const { resolver, keycloak } = setup({ cacheTtlMs: 300_000 });

    await Promise.all([resolver.resolve(gestores), resolver.resolve(gestores)]);

    expect(keycloak.reads.filter((r) => r.startsWith('/clients?'))).toHaveLength(1);
  });

  it('does not keep a failure', async () => {
    const { resolver, keycloak } = setup({ cacheTtlMs: 300_000 });
    keycloak.outage = 503;

    await expect(resolver.resolve(gestores)).rejects.toBeInstanceOf(KeycloakAdminError);

    keycloak.outage = undefined;
    await expect(resolver.resolve(gestores)).resolves.toMatchObject({ kind: 'members' });
  });
});

describe('Keycloak Admin API client', () => {
  it('signs in with client credentials once and only reads', async () => {
    const { resolver, keycloak } = setup();

    await resolver.resolve(gestores);
    await resolver.resolve(gestores);

    expect(keycloak.tokensIssued).toBe(1);
  });

  it('fails with a reason that holds no secret when the credentials are refused', async () => {
    const keycloak = fakeKeycloak(realm());
    const api = keycloakAdminClient(
      { ...FAKE_KEYCLOAK_CONFIG, clientSecret: 'wrong-secret' },
      { fetch: keycloak.fetch },
    );

    const error = await api.findClient('govpay').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(KeycloakAdminError);
    expect((error as Error).message).toBe('Keycloak Admin API: token endpoint answered 401');
  });

  it('turns an unreachable Keycloak into a KeycloakAdminError', async () => {
    const api = keycloakAdminClient(FAKE_KEYCLOAK_CONFIG, {
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    });

    await expect(api.findClient('govpay')).rejects.toThrow(
      'Keycloak Admin API: token endpoint unreachable',
    );
  });

  it('splits an issuer into the base URL and the realm', () => {
    expect(splitIssuer('https://autentica.gov.st/realms/gov')).toEqual({
      baseUrl: 'https://autentica.gov.st',
      realm: 'gov',
    });
    expect(splitIssuer('http://localhost:8080/auth/realms/Test-IAM/')).toEqual({
      baseUrl: 'http://localhost:8080/auth',
      realm: 'Test-IAM',
    });
    expect(splitIssuer('https://autentica.gov.st/')).toBeNull();
  });
});
