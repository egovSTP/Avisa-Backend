/**
 * autenticaAuth (Avisa-Frontend, direct) and the guards, through the real app.
 */
import request from 'supertest';
import winston from 'winston';
import {
  autenticaUserClaims,
  createSigner,
  keySetOf,
  mintToken,
  TEST_AUTENTICA_CLIENT,
  TEST_AUTENTICA_ISSUER,
  TEST_ROLES,
  testAutenticaConfig,
  type TestSigner,
} from '../../tests/support/auth.js';
import { createApp, type Feature } from '../app.js';
import type { Problem } from '../http/problem.js';
import { createLogger } from '../logging/logger.js';
import { autenticaAuth } from './autentica-auth.js';
import { requireAdmin, requireInstitutionManager, requireSystem, requireUser } from './guards.js';

const logger = createLogger({
  level: 'error',
  service: 'avisa-test',
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  transports: [new winston.transports.Console({ silent: true })],
});

const routes: Feature = {
  basePath: '/t',
  access: 'frontend',
  register(router) {
    router.get('/whoami', (req, res) => {
      res.json(req.principal);
    });
    router.get('/me', requireUser(), (_req, res) => {
      res.json({ ok: true });
    });
    router.get('/notifications', requireSystem(), (_req, res) => {
      res.json({ ok: true });
    });
    router.get('/admin', requireAdmin(TEST_ROLES), (_req, res) => {
      res.json({ ok: true });
    });
    router.get('/institution', requireInstitutionManager(TEST_ROLES), (_req, res) => {
      res.json({ ok: true });
    });
  },
};

let autentica: TestSigner;

beforeAll(async () => {
  autentica = await createSigner('autentica-key');
});

function app() {
  const frontend = autenticaAuth({
    config: testAutenticaConfig(),
    keys: keySetOf(autentica),
    logger,
  });
  return createApp({
    nodeEnv: 'test',
    logger,
    readiness: [],
    authenticators: { pdi: frontend, frontend },
    features: [routes],
  });
}

function bearer(
  overrides: Parameters<typeof autenticaUserClaims>[0] = {},
  issuer = TEST_AUTENTICA_ISSUER,
) {
  return mintToken(autenticaUserClaims(overrides), { signer: autentica, issuer }).then(
    (token) => `Bearer ${token}`,
  );
}

function expectStatus(res: request.Response, status: number): void {
  expect(res.status).toBe(status);
  if (status >= 400) {
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect((res.body as Problem).status).toBe(status);
  }
}

describe('autenticaAuth', () => {
  it('builds the user principal from a valid access token', async () => {
    const res = await request(app())
      .get('/t/whoami')
      .set('Authorization', await bearer({ institutionId: 'inst-saude' }));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      kind: 'user',
      userId: '0b7e9f3a-2c4d-4e6f-8a1b-9c0d1e2f3a4b',
      roles: ['offline_access', TEST_ROLES.admin],
      institutionId: 'inst-saude',
    });
  });

  it('refuses a missing or non-Bearer Authorization header: 401', async () => {
    expectStatus(await request(app()).get('/t/whoami'), 401);
    expectStatus(await request(app()).get('/t/whoami').set('Authorization', 'Basic abc'), 401);
  });

  it('refuses a token from another realm: 401', async () => {
    const auth = await bearer({}, 'https://autentica.test/realms/other');
    expectStatus(await request(app()).get('/t/whoami').set('Authorization', auth), 401);
  });

  it('refuses a token issued to another client: 401', async () => {
    const auth = await bearer({ azp: 'gov-pay' });
    expectStatus(await request(app()).get('/t/whoami').set('Authorization', auth), 401);
  });

  it('refuses an ID token: 401', async () => {
    const auth = await bearer({ typ: 'ID' });
    expectStatus(await request(app()).get('/t/whoami').set('Authorization', auth), 401);
  });

  it('refuses a service-account token on the user path: 401', async () => {
    const auth = await bearer({ preferred_username: `service-account-${TEST_AUTENTICA_CLIENT}` });
    expectStatus(await request(app()).get('/t/whoami').set('Authorization', auth), 401);
  });

  it('refuses an expired token and one signed by another key: 401', async () => {
    const expired = await mintToken(autenticaUserClaims(), {
      signer: autentica,
      issuer: TEST_AUTENTICA_ISSUER,
      expiresIn: -300,
    });
    const forged = await mintToken(autenticaUserClaims(), {
      signer: await createSigner('autentica-key'),
      issuer: TEST_AUTENTICA_ISSUER,
    });
    for (const token of [expired, forged]) {
      expectStatus(
        await request(app()).get('/t/whoami').set('Authorization', `Bearer ${token}`),
        401,
      );
    }
  });

  it('ignores client roles of other clients', async () => {
    const auth = await bearer({
      resource_access: { 'gov-pay': { roles: [TEST_ROLES.admin] } },
    });
    const res = await request(app()).get('/t/whoami').set('Authorization', auth);
    expect(res.body).toMatchObject({ roles: ['offline_access'] });
  });
});

describe('guards', () => {
  it('requireUser lets a person in; requireSystem keeps them out (403)', async () => {
    const auth = await bearer();
    expectStatus(await request(app()).get('/t/me').set('Authorization', auth), 200);
    expectStatus(await request(app()).get('/t/notifications').set('Authorization', auth), 403);
  });

  it('requireAdmin needs the admin role', async () => {
    const admin = await bearer();
    const citizen = await bearer({ resource_access: {} });
    expectStatus(await request(app()).get('/t/admin').set('Authorization', admin), 200);
    expectStatus(await request(app()).get('/t/admin').set('Authorization', citizen), 403);
  });

  it('requireInstitutionManager needs the manager role and the institution claim', async () => {
    const managerRoles = { [TEST_AUTENTICA_CLIENT]: { roles: [TEST_ROLES.institutionManager] } };
    const manager = await bearer({ resource_access: managerRoles, institutionId: 'inst-saude' });
    const noInstitution = await bearer({ resource_access: managerRoles });
    const adminOnly = await bearer({ institutionId: 'inst-saude' });

    expectStatus(await request(app()).get('/t/institution').set('Authorization', manager), 200);
    expectStatus(
      await request(app()).get('/t/institution').set('Authorization', noInstitution),
      403,
    );
    expectStatus(await request(app()).get('/t/institution').set('Authorization', adminOnly), 403);
  });
});
