/**
 * The `me` access (T6.3) through the real app: Avisa-Frontend's session, or a State
 * portal's API key with the person's Autentica token issued to that portal's client.
 */
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import {
  autenticaUserClaims,
  createSigner,
  fakeApiKeyLookup,
  GOVPAY,
  keySetOf,
  mintToken,
  TEST_ROLES,
  testApiKeyConfig,
  testAutenticaConfig,
  type FakeApiKeyLookup,
  type TestSigner,
} from '../../tests/support/auth.js';
import { captureLogs } from '../../tests/integration/support/logs.js';
import {
  memorySessionRepository,
  TEST_FRONTEND_ORIGIN,
  testLoginConfig,
  type MemorySessions,
} from '../../tests/support/sessions.js';
import { createApp, type Feature } from '../app.js';
import type { Problem } from '../http/problem.js';
import type { SystemRecord } from '../modules/api-keys/repository.js';
import { createAuthenticators } from './authenticators.js';
import { CSRF_HEADER } from './csrf.js';
import { USER_TOKEN_HEADER } from './me-auth.js';
import { newSessionId, SESSION_COOKIE, sessionKey } from './session-cookies.js';
import type { JWTVerifyGetKey } from 'jose';

const PERSON = '7c1f0a52-1111-4222-8333-944455566677';

/** Echoes the principal the access established. */
const echo: Feature = {
  basePath: '/me',
  access: 'me',
  register(router) {
    router.get('/who', (req, res) => {
      res.json(req.principal);
    });
    router.post('/who', (req, res) => {
      res.json(req.principal);
    });
  },
};

const NO_CLIENT: SystemRecord = {
  id: '01938a52-0000-7000-8000-000000000002',
  name: 'sem-portal',
  institutionId: 'inst-financas',
  status: 'active',
  autenticaClientId: null,
};

let autentica: TestSigner;
let keys: FakeApiKeyLookup;
let sessions: MemorySessions;
let govpayKey: string;
let noClientKey: string;
const logs = captureLogs();

beforeAll(async () => {
  autentica = await createSigner('autentica-key');
});

beforeEach(() => {
  keys = fakeApiKeyLookup();
  sessions = memorySessionRepository();
  govpayKey = keys.add(GOVPAY).key;
  noClientKey = keys.add(NO_CLIENT).key;
});

function app(keySet: JWTVerifyGetKey = keySetOf(autentica)) {
  return createApp({
    nodeEnv: 'test',
    logger: logs.logger,
    readiness: [],
    authenticators: createAuthenticators({
      config: {
        apiKey: testApiKeyConfig(),
        autentica: testAutenticaConfig(),
        autenticaJwksUrl: new URL('https://autentica.test/certs'),
        roles: TEST_ROLES,
        login: testLoginConfig(),
      },
      apiKeys: keys,
      sessions,
      keys: keySet,
      logger: logs.logger,
    }),
    features: [echo],
  });
}

/** The person's token, as Autentica issues it to GovPay's portal. */
function portalToken(overrides: Parameters<typeof autenticaUserClaims>[0] = {}, expiresIn = 300) {
  return mintToken(
    autenticaUserClaims({
      sub: PERSON,
      azp: 'govpay-portal',
      preferred_username: 'maria',
      institutionId: 'inst-financas',
      ...overrides,
    }),
    { signer: autentica, expiresIn },
  );
}

function asPortal(token: string | undefined, apiKey = govpayKey) {
  const req = request(app()).get('/me/who').set('X-API-Key', apiKey);
  return token === undefined ? req : req.set(USER_TOKEN_HEADER, token);
}

function expectProblem(res: request.Response, status: number): Problem {
  expect(res.status).toBe(status);
  return res.body as Problem;
}

describe('the me access, from a State portal', () => {
  it('lets the person in, with the portal’s system', async () => {
    const res = await asPortal(await portalToken());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      kind: 'user',
      userId: PERSON,
      roles: [],
      institutionId: 'inst-financas',
      portal: { systemId: GOVPAY.id, systemName: 'govpay' },
      expiresAt: expect.any(String) as string,
    });
    // The token's exp (minted for 300 s): a long-lived response ends then (T6.4).
    const expiresAt = Date.parse((res.body as { expiresAt: string }).expiresAt);
    expect(Math.abs(expiresAt - (Date.now() + 300_000))).toBeLessThan(5_000);
  });

  it('accepts the token with a Bearer prefix', async () => {
    const res = await asPortal(`Bearer ${await portalToken()}`);
    expect(res.status).toBe(200);
  });

  it('takes the person from the token only, never from the request', async () => {
    const res = await request(app())
      .post('/me/who?userId=someone-else')
      .set('X-API-Key', govpayKey)
      .set(USER_TOKEN_HEADER, await portalToken())
      .send({ userId: 'someone-else' });
    expect(res.status).toBe(200);
    expect((res.body as { userId: string }).userId).toBe(PERSON);
  });

  it('needs no CSRF headers: there is no cookie to ride on', async () => {
    const res = await request(app())
      .post('/me/who')
      .set('X-API-Key', govpayKey)
      .set(USER_TOKEN_HEADER, await portalToken());
    expect(res.status).toBe(200);
  });

  it('refuses without the person’s token (401)', async () => {
    const problem = expectProblem(await asPortal(undefined), 401);
    expect(problem.detail).toContain(USER_TOKEN_HEADER);
  });

  it('refuses a token issued to another client: Avisa’s own, or another portal (401)', async () => {
    expectProblem(await asPortal(await portalToken({ azp: 'avisa' })), 401);
    expectProblem(await asPortal(await portalToken({ azp: 'saude-portal' })), 401);
  });

  it('refuses an expired token, a forged one, another issuer, an ID token (401)', async () => {
    expectProblem(await asPortal(await portalToken({}, -120)), 401);
    const forger = await createSigner('autentica-key');
    const forged = await mintToken(autenticaUserClaims({ azp: 'govpay-portal' }), {
      signer: forger,
    });
    expectProblem(await asPortal(forged), 401);
    const elsewhere = await mintToken(autenticaUserClaims({ azp: 'govpay-portal' }), {
      signer: autentica,
      issuer: 'https://autentica.test/realms/other',
    });
    expectProblem(await asPortal(elsewhere), 401);
    expectProblem(await asPortal(await portalToken({ typ: 'ID' })), 401);
    expectProblem(await asPortal('not-a-jwt'), 401);
  });

  it('refuses a service account’s token (401)', async () => {
    const token = await portalToken({ preferred_username: 'service-account-govpay-portal' });
    expectProblem(await asPortal(token), 401);
  });

  it('refuses a system with no Autentica portal client (403)', async () => {
    expectProblem(await asPortal(await portalToken(), noClientKey), 403);
  });

  it('refuses a bad API key before looking at the token (401)', async () => {
    expectProblem(await asPortal(await portalToken(), 'avisa_nope'), 401);
  });

  it('answers 503 when the realm keys cannot be fetched', async () => {
    const down: JWTVerifyGetKey = () => Promise.reject(new Error('connect ECONNREFUSED'));
    const res = await request(app(down))
      .get('/me/who')
      .set('X-API-Key', govpayKey)
      .set(USER_TOKEN_HEADER, await portalToken());
    expectProblem(res, 503);
  });

  it('never logs the token', async () => {
    const token = await portalToken({ azp: 'other' });
    await asPortal(token);
    expect(logs.text()).toContain('token issued to another client');
    expect(logs.text()).not.toContain(token);
    expect(logs.text()).not.toContain(token.split('.')[2] ?? '');
  });
});

describe('the me access, from Avisa-Frontend', () => {
  async function signIn(): Promise<string> {
    const cookie = newSessionId();
    const id = sessionKey(cookie);
    if (id === undefined) throw new Error('bad session id');
    await sessions.insert({
      id,
      sub: PERSON,
      name: 'Maria',
      email: null,
      roles: [TEST_ROLES.admin],
      institutionId: null,
      institutionName: null,
      sid: `sid-${randomBytes(4).toString('hex')}`,
      idToken: 'id-token',
    });
    return `${SESSION_COOKIE}=${cookie}`;
  }

  it('lets the session’s person in, with no portal', async () => {
    const res = await request(app())
      .get('/me/who')
      .set('Cookie', await signIn())
      .set('Origin', TEST_FRONTEND_ORIGIN);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ kind: 'user', userId: PERSON });
    expect(res.body).not.toHaveProperty('portal');
  });

  it('applies the CSRF check to changes', async () => {
    const cookie = await signIn();
    expectProblem(await request(app()).post('/me/who').set('Cookie', cookie), 403);
    const ok = await request(app())
      .post('/me/who')
      .set('Cookie', cookie)
      .set('Origin', TEST_FRONTEND_ORIGIN)
      .set(CSRF_HEADER.name, CSRF_HEADER.value);
    expect(ok.status).toBe(200);
  });

  it('refuses without a session (401)', async () => {
    expectProblem(await request(app()).get('/me/who'), 401);
  });
});
