/**
 * The Autentica path with the production wiring (createAuthenticators): the realm's
 * JWKS served over HTTP by a local server. Fetching, caching and failure. Needs no
 * Docker: API keys are in memory here (tests/support/auth.ts).
 */
import request from 'supertest';
import { createApp, type Feature } from '../../src/app.js';
import { createAuthenticators } from '../../src/auth/authenticators.js';
import {
  autenticaUserClaims,
  createSigner,
  fakeApiKeyLookup,
  mintToken,
  testApiKeyConfig,
  testAutenticaConfig,
  TEST_ROLES,
  type TestSigner,
} from '../support/auth.js';
import { startJwksServer, type JwksServer } from '../support/jwks-server.js';
import { captureLogs } from './support/logs.js';

const echo: Feature = {
  basePath: '/echo',
  access: 'frontend',
  register(router) {
    router.get('/', (req, res) => {
      res.json(req.principal);
    });
  },
};

let autentica: TestSigner;
let jwks: JwksServer;

function buildApp() {
  const { logger } = captureLogs();
  return createApp({
    nodeEnv: 'test',
    logger,
    readiness: [],
    authenticators: createAuthenticators({
      config: {
        apiKey: testApiKeyConfig(),
        autentica: testAutenticaConfig(),
        autenticaJwksUrl: jwks.url,
        roles: TEST_ROLES,
      },
      apiKeys: fakeApiKeyLookup(),
      logger,
    }),
    features: [echo],
  });
}

function bearer(token: string): string {
  return `Bearer ${token}`;
}

beforeEach(async () => {
  autentica = await createSigner('autentica-1');
  jwks = await startJwksServer([autentica]);
});

afterEach(async () => {
  await jwks.close().catch(() => undefined);
});

describe('Autentica remote JWKS', () => {
  it('fetches the key set once and reuses it', async () => {
    const app = buildApp();
    for (let i = 0; i < 3; i += 1) {
      const token = await mintToken(autenticaUserClaims(), { signer: autentica });
      const res = await request(app).get('/echo').set('Authorization', bearer(token));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ kind: 'user', userId: autenticaUserClaims().sub });
    }
    expect(jwks.hits).toBe(1);
  });

  it('refuses a token whose kid the key set does not have, without hammering the server', async () => {
    const app = buildApp();
    const stranger = await createSigner('unknown-kid');
    for (let i = 0; i < 3; i += 1) {
      const token = await mintToken(autenticaUserClaims(), { signer: stranger });
      expect((await request(app).get('/echo').set('Authorization', bearer(token))).status).toBe(
        401,
      );
    }
    // First fetch, then the cooldown stops a refetch per forged kid.
    expect(jwks.hits).toBe(1);
  });

  it('answers 503 when the JWKS endpoint is down', async () => {
    const app = buildApp();
    await jwks.close();
    const token = await mintToken(autenticaUserClaims(), { signer: autentica });

    const res = await request(app).get('/echo').set('Authorization', bearer(token));

    expect(res.status).toBe(503);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
  });
});
