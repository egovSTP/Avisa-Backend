/**
 * The Avisa-Frontend login through the real app (T5.1, ADR 0006): /auth routes, the
 * session authenticator and the CSRF check, with a fake Autentica and sessions in memory.
 */
import { SignJWT } from 'jose';
import request from 'supertest';
import winston from 'winston';
import {
  createSigner,
  keySetOf,
  TEST_AUTENTICA_CLIENT,
  TEST_AUTENTICA_ISSUER,
  TEST_ROLES,
  testApiKeyConfig,
  testAutenticaConfig,
  fakeApiKeyLookup,
  type TestSigner,
  unusedKeySet,
} from '../../../tests/support/auth.js';
import {
  AUTHORIZE_URL,
  END_SESSION_URL,
  fakeOidc,
  memorySessionRepository,
  TEST_FRONTEND_ORIGIN,
  testLoginConfig,
  type FakeOidc,
  type MemorySessions,
} from '../../../tests/support/sessions.js';
import { createApp, type Feature } from '../../app.js';
import { createAuthenticators } from '../../auth/authenticators.js';
import { BACKCHANNEL_LOGOUT_EVENT } from '../../auth/logout-token.js';
import { LOGIN_COOKIE, SESSION_COOKIE, sessionKey } from '../../auth/session-cookies.js';
import { ServiceUnavailableError } from '../../http/errors.js';
import { createLogger } from '../../logging/logger.js';
import { authService } from './service.js';

const logger = createLogger({
  level: 'error',
  service: 'avisa-test',
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  transports: [new winston.transports.Console({ silent: true })],
});

const whoami: Feature = {
  basePath: '/admin',
  access: 'frontend',
  register(router) {
    router.get('/whoami', (req, res) => {
      res.json(req.principal);
    });
    router.post('/echo', (_req, res) => {
      res.json({ ok: true });
    });
  },
};

let signer: TestSigner;
let oidc: FakeOidc;
let sessions: MemorySessions;

beforeAll(async () => {
  signer = await createSigner('autentica-key');
});

beforeEach(() => {
  oidc = fakeOidc(signer);
  sessions = memorySessionRepository();
});

function app(
  options: {
    configured?: boolean;
    findInstitution?: (id: string) => Promise<{ name: string; status: string } | null>;
  } = {},
) {
  const login = testLoginConfig();
  const configured = options.configured ?? true;
  return createApp({
    nodeEnv: 'test',
    logger,
    readiness: [],
    authenticators: createAuthenticators({
      keys: unusedKeySet(),
      config: {
        apiKey: testApiKeyConfig(),
        autentica: testAutenticaConfig(),
        autenticaJwksUrl: new URL('https://autentica.test/certs'),
        roles: TEST_ROLES,
        ...(configured ? { login } : {}),
      },
      apiKeys: fakeApiKeyLookup(),
      sessions,
      logger,
    }),
    features: [whoami],
    auth: configured
      ? {
          login,
          service: authService({
            oidc,
            sessions,
            login,
            autentica: testAutenticaConfig(),
            roles: TEST_ROLES,
            keys: keySetOf(signer),
            ...(options.findInstitution ? { findInstitution: options.findInstitution } : {}),
            logger,
          }),
        }
      : {},
  });
}

/** Set-Cookie lines of a response. */
function setCookies(res: request.Response): string[] {
  const header: unknown = res.headers['set-cookie'];
  return Array.isArray(header) ? (header as string[]) : [];
}

/** Value a response set for a cookie (undefined when not set or cleared). */
function cookieValue(res: request.Response, name: string): string | undefined {
  const line = setCookies(res).find((c) => c.startsWith(`${name}=`));
  const value = line?.slice(name.length + 1).split(';')[0];
  return value === undefined || value === '' ? undefined : value;
}

/** Runs login + callback; returns the session cookie value. */
async function signIn(target = app(), returnTo = '/envios'): Promise<string> {
  const start = await request(target).get(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  const state = new URL(start.headers.location ?? '').searchParams.get('state') ?? '';
  const loginCookie = cookieValue(start, LOGIN_COOKIE) ?? '';
  const callback = await request(target)
    .get(`/auth/callback?code=good-code&state=${state}`)
    .set('Cookie', `${LOGIN_COOKIE}=${loginCookie}`);
  expect(callback.status).toBe(303);
  const session = cookieValue(callback, SESSION_COOKIE);
  if (session === undefined) throw new Error('no session cookie');
  return session;
}

const withSession = (value: string) => `${SESSION_COOKIE}=${value}`;

describe('/auth/login', () => {
  it('redirects to Autentica with a signed, HttpOnly __Host- login cookie', async () => {
    const res = await request(app()).get('/auth/login?returnTo=/envios');

    expect(res.status).toBe(302);
    expect(res.headers.location).toMatch(new RegExp(`^${AUTHORIZE_URL}\\?state=`));
    expect(res.headers['cache-control']).toBe('no-store');
    const line = setCookies(res).find((c) => c.startsWith(`${LOGIN_COOKIE}=`)) ?? '';
    expect(line).toMatch(/HttpOnly/);
    expect(line).toMatch(/Secure/);
    expect(line).toMatch(/SameSite=Lax/);
    expect(line).toMatch(/Path=\//);
    expect(line).not.toMatch(/Domain=/);
  });

  it('sends the browser to the frontend when Autentica is down', async () => {
    oidc.failWith = new ServiceUnavailableError('down');
    const res = await request(app()).get('/auth/login');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(
      `${TEST_FRONTEND_ORIGIN}/sessao-terminada?motivo=indisponivel`,
    );
  });

  it('answers 503 when the login is not configured', async () => {
    const res = await request(app({ configured: false })).get('/auth/login');
    expect(res.status).toBe(503);
  });
});

describe('/auth/callback', () => {
  it('creates a session and returns to returnTo on the frontend', async () => {
    const target = app();
    const start = await request(target).get('/auth/login?returnTo=/envios?pagina=2');
    const state = new URL(start.headers.location ?? '').searchParams.get('state') ?? '';
    const res = await request(target)
      .get(`/auth/callback?code=good-code&state=${state}`)
      .set('Cookie', `${LOGIN_COOKIE}=${cookieValue(start, LOGIN_COOKIE) ?? ''}`);

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${TEST_FRONTEND_ORIGIN}/envios?pagina=2`);
    const line = setCookies(res).find((c) => c.startsWith(`${SESSION_COOKIE}=`)) ?? '';
    expect(line).toMatch(/HttpOnly/);
    expect(line).toMatch(/Secure/);
    expect(line).toMatch(/Max-Age=36000/);
    // The login cookie is single use.
    expect(setCookies(res).some((c) => c.startsWith(`${LOGIN_COOKIE}=;`))).toBe(true);

    // Only the hash of the cookie is stored, with the identity and no access token.
    const [row] = [...sessions.rows.values()];
    expect(row?.id).toMatch(/^[0-9a-f]{64}$/);
    expect(row).toMatchObject({
      sub: oidc.next.idClaims.sub,
      name: 'Ana Costa',
      sid: 'keycloak-sid-1',
      roles: ['offline_access', TEST_ROLES.admin],
    });
    expect(JSON.stringify(row)).not.toContain(cookieValue(res, SESSION_COOKIE));
  });

  it('refuses an unsafe returnTo: lands on the root', async () => {
    for (const returnTo of ['https://evil.example/', '//evil.example', '/\\evil.example']) {
      const target = app();
      const start = await request(target).get(
        `/auth/login?returnTo=${encodeURIComponent(returnTo)}`,
      );
      const state = new URL(start.headers.location ?? '').searchParams.get('state') ?? '';
      const res = await request(target)
        .get(`/auth/callback?code=good-code&state=${state}`)
        .set('Cookie', `${LOGIN_COOKIE}=${cookieValue(start, LOGIN_COOKIE) ?? ''}`);
      expect(res.headers.location).toBe(`${TEST_FRONTEND_ORIGIN}/`);
    }
  });

  it('starts a new login when the callback lost its login (no cookie, tampered, wrong state)', async () => {
    const target = app();
    const start = await request(target).get('/auth/login?returnTo=/envios');
    const state = new URL(start.headers.location ?? '').searchParams.get('state') ?? '';
    const cookie = cookieValue(start, LOGIN_COOKIE) ?? '';
    const tampered = `${cookie.slice(0, -2)}xx`;

    const attempts = [
      // A reloaded callback: the login cookie was already used.
      request(target).get(`/auth/callback?code=good-code&state=${state}`),
      request(target)
        .get(`/auth/callback?code=good-code&state=${state}`)
        .set('Cookie', `${LOGIN_COOKIE}=${tampered}`),
      request(target)
        .get('/auth/callback?code=good-code&state=other')
        .set('Cookie', `${LOGIN_COOKIE}=${cookie}`),
    ];
    for (const attempt of attempts) {
      const res = await attempt;
      expect(res.status).toBe(302);
      const restarted = new URL(res.headers.location ?? '');
      expect(restarted.href).toMatch(new RegExp(`^${AUTHORIZE_URL}\\?state=`));
      expect(restarted.searchParams.get('state')).toMatch(/\.restarted$/);
      expect(cookieValue(res, LOGIN_COOKIE)).toBeDefined();
      expect(cookieValue(res, SESSION_COOKIE)).toBeUndefined();
    }
    expect(sessions.rows.size).toBe(0);
  });

  it('a restarted login finishes normally, on the start page', async () => {
    const target = app();
    const restart = await request(target).get('/auth/callback?code=good-code&state=stale');
    const state = new URL(restart.headers.location ?? '').searchParams.get('state') ?? '';
    const res = await request(target)
      .get(`/auth/callback?code=good-code&state=${encodeURIComponent(state)}`)
      .set('Cookie', `${LOGIN_COOKIE}=${cookieValue(restart, LOGIN_COOKIE) ?? ''}`);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${TEST_FRONTEND_ORIGIN}/`);
    expect(cookieValue(res, SESSION_COOKIE)).toBeDefined();
  });

  it('restarts only once: a restarted login that loses its cookie again stops', async () => {
    const target = app();
    const restart = await request(target).get('/auth/callback?code=good-code&state=stale');
    const state = new URL(restart.headers.location ?? '').searchParams.get('state') ?? '';
    // The browser did not keep the new login cookie either.
    const res = await request(target).get(
      `/auth/callback?code=good-code&state=${encodeURIComponent(state)}`,
    );
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${TEST_FRONTEND_ORIGIN}/sessao-terminada?motivo=falha`);
  });

  it('fails when Autentica refuses the code', async () => {
    const target = app();
    const start = await request(target).get('/auth/login');
    const state = new URL(start.headers.location ?? '').searchParams.get('state') ?? '';
    const res = await request(target)
      .get(`/auth/callback?code=bad-code&state=${state}`)
      .set('Cookie', `${LOGIN_COOKIE}=${cookieValue(start, LOGIN_COOKIE) ?? ''}`);
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(`${TEST_FRONTEND_ORIGIN}/sessao-terminada?motivo=falha`);
    expect(cookieValue(res, SESSION_COOKIE)).toBeUndefined();
    expect(sessions.rows.size).toBe(0);
  });

  it('sends the browser to the frontend when Autentica is down during a restart', async () => {
    oidc.failWith = new ServiceUnavailableError('down');
    const res = await request(app()).get('/auth/callback?code=good-code&state=stale');
    expect(res.status).toBe(303);
    expect(res.headers.location).toBe(
      `${TEST_FRONTEND_ORIGIN}/sessao-terminada?motivo=indisponivel`,
    );
  });

  it('fails when the access token is not for Avisa', async () => {
    oidc.next.accessClaims = { ...oidc.next.accessClaims, azp: 'gov-pay' };
    await expect(signIn()).rejects.toThrow();
    expect(sessions.rows.size).toBe(0);
  });

  it('replaces a session the browser already had', async () => {
    const target = app();
    const first = await signIn(target);
    const start = await request(target).get('/auth/login');
    const state = new URL(start.headers.location ?? '').searchParams.get('state') ?? '';
    await request(target)
      .get(`/auth/callback?code=good-code&state=${state}`)
      .set(
        'Cookie',
        `${LOGIN_COOKIE}=${cookieValue(start, LOGIN_COOKIE) ?? ''}; ${withSession(first)}`,
      );
    expect(sessions.rows.size).toBe(1);
    expect((await request(target).get('/auth/me').set('Cookie', withSession(first))).status).toBe(
      401,
    );
  });
});

describe('/auth/me', () => {
  it('returns who has the session, with profiles', async () => {
    oidc.next.accessClaims = {
      ...oidc.next.accessClaims,
      resource_access: { [TEST_AUTENTICA_CLIENT]: { roles: [TEST_ROLES.institutionManager] } },
      institutionId: 'inst-financas',
      institutionName: 'Ministério das Finanças',
    };
    const target = app();
    const session = await signIn(target);
    const res = await request(target).get('/auth/me').set('Cookie', withSession(session));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      name: 'Ana Costa',
      email: 'ana.costa@inic.gov.st',
      institution: { id: 'inst-financas', name: 'Ministério das Finanças', status: 'active' },
      profiles: ['institution-manager'],
    });
  });

  it("names the institution from Avisa's synced list when the token has only its id", async () => {
    oidc.next.accessClaims = {
      ...oidc.next.accessClaims,
      resource_access: { [TEST_AUTENTICA_CLIENT]: { roles: [TEST_ROLES.institutionManager] } },
      institutionId: 'inst-impostos',
    };
    const target = app({
      findInstitution: (id) =>
        Promise.resolve(
          id === 'inst-impostos' ? { name: 'Direção dos Impostos', status: 'active' } : null,
        ),
    });
    const session = await signIn(target);
    const res = await request(target).get('/auth/me').set('Cookie', withSession(session));
    expect(res.body).toMatchObject({
      institution: { id: 'inst-impostos', name: 'Direção dos Impostos', status: 'active' },
    });
  });

  it('says when Avisa does not know the institution, keeping the name from the token', async () => {
    oidc.next.accessClaims = {
      ...oidc.next.accessClaims,
      resource_access: { [TEST_AUTENTICA_CLIENT]: { roles: [TEST_ROLES.institutionManager] } },
      institutionId: 'inst-falsa',
      institutionName: 'Instituição Falsa',
    };
    const target = app({ findInstitution: () => Promise.resolve(null) });
    const session = await signIn(target);
    const res = await request(target).get('/auth/me').set('Cookie', withSession(session));
    expect(res.body).toMatchObject({
      institution: { id: 'inst-falsa', name: 'Instituição Falsa', status: 'unknown' },
    });
  });

  it('says when the institution is inactive in Avisa', async () => {
    oidc.next.accessClaims = {
      ...oidc.next.accessClaims,
      resource_access: { [TEST_AUTENTICA_CLIENT]: { roles: [TEST_ROLES.institutionManager] } },
      institutionId: 'inst-extinta',
    };
    const target = app({
      findInstitution: () => Promise.resolve({ name: 'Instituição Extinta', status: 'inactive' }),
    });
    const session = await signIn(target);
    const res = await request(target).get('/auth/me').set('Cookie', withSession(session));
    expect(res.body).toMatchObject({
      institution: { id: 'inst-extinta', name: 'Instituição Extinta', status: 'inactive' },
    });
  });

  it('answers 401 without a session, and clears a dead cookie', async () => {
    const target = app();
    expect((await request(target).get('/auth/me')).status).toBe(401);
    const res = await request(target)
      .get('/auth/me')
      .set('Cookie', withSession('x'.repeat(43)));
    expect(res.status).toBe(401);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(setCookies(res).some((c) => c.startsWith(`${SESSION_COOKIE}=;`))).toBe(true);
  });
});

describe('frontend access (session cookie)', () => {
  it('authenticates with the session: the principal comes from the session', async () => {
    const target = app();
    const session = await signIn(target);
    const res = await request(target).get('/admin/whoami').set('Cookie', withSession(session));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      kind: 'user',
      userId: oidc.next.idClaims.sub,
      roles: ['offline_access', TEST_ROLES.admin],
      email: 'ana.costa@inic.gov.st',
      name: 'Ana Costa',
      sessionKey: sessionKey(session),
      expiresAt: expect.any(String) as string,
    });
    // The idle deadline (30 minutes) comes first: the session was just touched (T6.4).
    const expiresAt = Date.parse((res.body as { expiresAt: string }).expiresAt);
    expect(Math.abs(expiresAt - (Date.now() + 30 * 60_000))).toBeLessThan(5_000);
  });

  it('refuses without a session (401), and a Bearer token is not a way in', async () => {
    const target = app();
    expect((await request(target).get('/admin/whoami')).status).toBe(401);
    expect(
      (await request(target).get('/admin/whoami').set('Authorization', 'Bearer abc')).status,
    ).toBe(401);
  });

  it('refuses a state-changing request that fails the CSRF check (403)', async () => {
    const target = app();
    const session = await signIn(target);
    const post = () => request(target).post('/admin/echo').set('Cookie', withSession(session));

    expect((await post()).status).toBe(403);
    expect((await post().set('X-Requested-With', 'XMLHttpRequest')).status).toBe(403);
    expect(
      (await post().set('Origin', 'https://evil.example').set('X-Requested-With', 'XMLHttpRequest'))
        .status,
    ).toBe(403);
    expect((await post().set('Origin', TEST_FRONTEND_ORIGIN)).status).toBe(403);
    expect(
      (await post().set('Origin', TEST_FRONTEND_ORIGIN).set('X-Requested-With', 'XMLHttpRequest'))
        .status,
    ).toBe(200);
    expect(
      (await post().set('Sec-Fetch-Site', 'same-origin').set('X-Requested-With', 'XMLHttpRequest'))
        .status,
    ).toBe(200);
  });

  it('answers 503 when the login is not configured', async () => {
    expect((await request(app({ configured: false })).get('/admin/whoami')).status).toBe(503);
  });
});

describe('/auth/logout', () => {
  const csrf = { Origin: TEST_FRONTEND_ORIGIN, 'X-Requested-With': 'XMLHttpRequest' };

  it('ends the session and returns the Autentica logout URL with id_token_hint', async () => {
    const target = app();
    const session = await signIn(target);
    const res = await request(target)
      .post('/auth/logout')
      .set(csrf)
      .set('Cookie', withSession(session));

    expect(res.status).toBe(200);
    const url = new URL((res.body as { logoutUrl: string }).logoutUrl);
    expect(`${url.origin}${url.pathname}`).toBe(END_SESSION_URL);
    expect(url.searchParams.get('id_token_hint')).toBe(
      `id-token-for-${String(oidc.next.idClaims.sub)}`,
    );
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe(
      `${TEST_FRONTEND_ORIGIN}/sessao-terminada`,
    );
    expect(setCookies(res).some((c) => c.startsWith(`${SESSION_COOKIE}=;`))).toBe(true);
    expect(sessions.rows.size).toBe(0);
    expect((await request(target).get('/auth/me').set('Cookie', withSession(session))).status).toBe(
      401,
    );
  });

  it('refuses a cross-site logout (403) and keeps the session', async () => {
    const target = app();
    const session = await signIn(target);
    const res = await request(target).post('/auth/logout').set('Cookie', withSession(session));
    expect(res.status).toBe(403);
    expect(sessions.rows.size).toBe(1);
  });

  it('ends the session even when Autentica is down: logoutUrl null', async () => {
    const target = app();
    const session = await signIn(target);
    oidc.failWith = new ServiceUnavailableError('down');
    const res = await request(target)
      .post('/auth/logout')
      .set(csrf)
      .set('Cookie', withSession(session));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ logoutUrl: null });
    expect(sessions.rows.size).toBe(0);
  });
});

describe('/auth/backchannel-logout', () => {
  async function logoutToken(claims: Record<string, unknown>, key = signer): Promise<string> {
    return new SignJWT({ events: { [BACKCHANNEL_LOGOUT_EVENT]: {} }, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: key.kid, typ: 'logout+jwt' })
      .setIssuer(TEST_AUTENTICA_ISSUER)
      .setAudience(TEST_AUTENTICA_CLIENT)
      .setIssuedAt()
      .setExpirationTime('2m')
      .setJti(crypto.randomUUID())
      .sign(key.privateKey);
  }

  const send = (target: ReturnType<typeof app>, token: string) =>
    request(target).post('/auth/backchannel-logout').type('form').send({ logout_token: token });

  it('ends the sessions with the token sid; a replay is refused', async () => {
    const target = app();
    await signIn(target);
    oidc.next.idClaims = { ...oidc.next.idClaims, sid: 'another-sid' };
    await signIn(target);
    expect(sessions.rows.size).toBe(2);

    const token = await logoutToken({ sid: 'keycloak-sid-1' });
    expect((await send(target, token)).status).toBe(200);
    expect([...sessions.rows.values()].map((s) => s.sid)).toEqual(['another-sid']);
    expect((await send(target, token)).status).toBe(400);
  });

  it('ends every session of the sub when the token has no sid', async () => {
    const target = app();
    await signIn(target);
    await signIn(target);
    const token = await logoutToken({ sub: String(oidc.next.idClaims.sub) });
    expect((await send(target, token)).status).toBe(200);
    expect(sessions.rows.size).toBe(0);
  });

  it('refuses a forged token, a token with a nonce, and no token (400)', async () => {
    const target = app();
    await signIn(target);
    const forged = await logoutToken({ sid: 'keycloak-sid-1' }, await createSigner(signer.kid));
    const withNonce = await logoutToken({ sid: 'keycloak-sid-1', nonce: 'n' });
    expect((await send(target, forged)).status).toBe(400);
    expect((await send(target, withNonce)).status).toBe(400);
    expect((await request(target).post('/auth/backchannel-logout')).status).toBe(400);
    expect(sessions.rows.size).toBe(1);
  });
});
