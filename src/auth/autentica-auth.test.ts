/**
 * readUserAccessToken (what the login reads from Autentica's access token) and the
 * guards, through the real app.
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
import { readUserAccessToken } from './autentica-auth.js';
import { requireAdmin, requireInstitutionManager, requireSystem, requireUser } from './guards.js';
import type { UserPrincipal } from './principal.js';
import { TokenRejected } from './verify.js';

const logger = createLogger({
  level: 'error',
  service: 'avisa-test',
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  transports: [new winston.transports.Console({ silent: true })],
});

let autentica: TestSigner;

beforeAll(async () => {
  autentica = await createSigner('autentica-key');
});

function read(token: string, expectedSubject?: string) {
  return readUserAccessToken(token, {
    config: testAutenticaConfig(),
    keys: keySetOf(autentica),
    logger,
    ...(expectedSubject === undefined ? {} : { expectedSubject }),
  });
}

function mint(
  overrides: Parameters<typeof autenticaUserClaims>[0] = {},
  issuer = TEST_AUTENTICA_ISSUER,
) {
  return mintToken(autenticaUserClaims(overrides), { signer: autentica, issuer });
}

async function expectRejected(token: Promise<string>, expectedSubject?: string): Promise<void> {
  await expect(read(await token, expectedSubject)).rejects.toBeInstanceOf(TokenRejected);
}

describe('readUserAccessToken', () => {
  it('reads subject, roles and institution from a valid access token', async () => {
    const claims = await read(
      await mint({ institutionId: 'inst-saude', institutionName: 'Ministério da Saúde' }),
    );
    expect(claims).toEqual({
      userId: '0b7e9f3a-2c4d-4e6f-8a1b-9c0d1e2f3a4b',
      roles: ['offline_access', TEST_ROLES.admin],
      institutionId: 'inst-saude',
      institutionName: 'Ministério da Saúde',
    });
  });

  it('refuses a token from another realm', async () => {
    await expectRejected(mint({}, 'https://autentica.test/realms/other'));
  });

  it('refuses a token issued to another client', async () => {
    await expectRejected(mint({ azp: 'gov-pay' }));
  });

  it('refuses an ID token', async () => {
    await expectRejected(mint({ typ: 'ID' }));
  });

  it('refuses a service-account token', async () => {
    await expectRejected(mint({ preferred_username: `service-account-${TEST_AUTENTICA_CLIENT}` }));
  });

  it('refuses a token for someone other than the ID token says', async () => {
    await expectRejected(mint(), 'someone-else');
  });

  it('refuses an expired token and one signed by another key', async () => {
    await expectRejected(mintToken(autenticaUserClaims(), { signer: autentica, expiresIn: -300 }));
    const forger = await createSigner('autentica-key');
    await expectRejected(mintToken(autenticaUserClaims(), { signer: forger }));
  });

  it('ignores client roles of other clients', async () => {
    const claims = await read(
      await mint({ resource_access: { 'gov-pay': { roles: [TEST_ROLES.admin] } } }),
    );
    expect(claims.roles).toEqual(['offline_access']);
  });
});

// --- Guards ---------------------------------------------------------------------------

const routes: Feature = {
  basePath: '/t',
  access: 'frontend',
  register(router) {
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

function appAs(user: Partial<UserPrincipal>) {
  const principal: UserPrincipal = {
    kind: 'user',
    userId: 'user-1',
    roles: [],
    institutionId: undefined,
    ...user,
  };
  const pass: Parameters<typeof createApp>[0]['authenticators']['pdi'] = (req, _res, next) => {
    req.principal = principal;
    next();
  };
  return createApp({
    nodeEnv: 'test',
    logger,
    readiness: [],
    authenticators: { pdi: pass, frontend: pass, me: pass },
    features: [routes],
  });
}

function expectStatus(res: request.Response, status: number): void {
  expect(res.status).toBe(status);
  if (status >= 400) {
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect((res.body as Problem).status).toBe(status);
  }
}

describe('guards', () => {
  it('requireUser lets a person in; requireSystem keeps them out (403)', async () => {
    expectStatus(await request(appAs({})).get('/t/me'), 200);
    expectStatus(await request(appAs({})).get('/t/notifications'), 403);
  });

  it('requireAdmin needs the admin role', async () => {
    expectStatus(await request(appAs({ roles: [TEST_ROLES.admin] })).get('/t/admin'), 200);
    expectStatus(await request(appAs({ roles: [] })).get('/t/admin'), 403);
  });

  it('requireInstitutionManager needs the manager role and an institution', async () => {
    const roles = [TEST_ROLES.institutionManager];
    expectStatus(
      await request(appAs({ roles, institutionId: 'inst-saude' })).get('/t/institution'),
      200,
    );
    expectStatus(await request(appAs({ roles })).get('/t/institution'), 403);
    expectStatus(
      await request(appAs({ roles: [TEST_ROLES.admin], institutionId: 'inst-saude' })).get(
        '/t/institution',
      ),
      403,
    );
  });
});
