/**
 * apiKeyAuth end to end through the real app (createApp), with real keys held in
 * memory. The SQL repository is tested against PostgreSQL in
 * tests/integration/api-keys.int.test.ts.
 */
import request from 'supertest';
import winston from 'winston';
import {
  fakeApiKeyLookup,
  GOVPAY,
  testApiKeyConfig,
  unknownApiKey,
  type FakeApiKeyLookup,
} from '../../tests/support/auth.js';
import { createApp, type Feature } from '../app.js';
import type { Problem } from '../http/problem.js';
import { createLogger } from '../logging/logger.js';
import type { ApiKeyLookup } from '../modules/api-keys/repository.js';
import { apiKeyAuth } from './api-key-auth.js';
import type { ApiKeyAuthConfig } from './config.js';

const HEADER = 'X-API-Key';
const PROBLEM_JSON = /^application\/problem\+json/;
const NOW = new Date('2026-12-11T10:00:00Z');

const logger = createLogger({
  level: 'error',
  service: 'avisa-test',
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  transports: [new winston.transports.Console({ silent: true })],
});

/** Echoes what the authenticator established, and what the body claimed. */
const echo: Feature = {
  basePath: '/echo',
  access: 'pdi',
  register(router) {
    router.post('/', (req, res) => {
      res.json({ principal: req.principal, body: req.body as unknown });
    });
  },
};

let keys: FakeApiKeyLookup;

beforeEach(() => {
  keys = fakeApiKeyLookup();
});

function app(options: { config?: ApiKeyAuthConfig; lookup?: ApiKeyLookup } = {}) {
  const handler = apiKeyAuth({
    config: options.config ?? testApiKeyConfig(),
    keys: options.lookup ?? keys,
    logger,
    now: () => NOW,
  });
  return createApp({
    nodeEnv: 'test',
    logger,
    readiness: [],
    authenticators: { pdi: handler, frontend: handler, me: handler },
    features: [echo],
  });
}

function expectProblem(res: request.Response, status: number, code: string): Problem {
  expect(res.status).toBe(status);
  expect(res.headers['content-type']).toMatch(PROBLEM_JSON);
  const problem = res.body as Problem;
  expect(problem).toMatchObject({ status, type: `urn:avisa:problem:${code}` });
  return problem;
}

describe('apiKeyAuth', () => {
  it('refuses a request without the API key: 401', async () => {
    const problem = expectProblem(await request(app()).post('/echo'), 401, 'unauthorized');
    expect(problem.detail).toContain('X-API-Key');
  });

  it('refuses a malformed key without looking it up: 401', async () => {
    const lookup: ApiKeyLookup = {
      findByHash: () => Promise.reject(new Error('must not be called')),
      markUsed: () => Promise.resolve(),
    };
    for (const bad of ['secret', 'avisa_short', `Bearer ${unknownApiKey()}`]) {
      expectProblem(
        await request(app({ lookup })).post('/echo').set(HEADER, bad),
        401,
        'unauthorized',
      );
    }
  });

  it('refuses a key that was never issued: 401', async () => {
    expectProblem(
      await request(app()).post('/echo').set(HEADER, unknownApiKey()),
      401,
      'unauthorized',
    );
  });

  it('refuses a revoked key: 401', async () => {
    const { key } = keys.add(GOVPAY, { revokedAt: new Date('2026-12-01T00:00:00Z') });

    expectProblem(await request(app()).post('/echo').set(HEADER, key), 401, 'unauthorized');
  });

  it('refuses an expired key, accepts one that expires later: 401 / 200', async () => {
    const expired = keys.add(GOVPAY, { expiresAt: new Date('2026-12-11T09:59:59Z') });
    const current = keys.add(GOVPAY, { expiresAt: new Date('2026-12-31T00:00:00Z') });

    expectProblem(await request(app()).post('/echo').set(HEADER, expired.key), 401, 'unauthorized');
    expect((await request(app()).post('/echo').set(HEADER, current.key)).status).toBe(200);
  });

  it.each(['suspended', 'retired'] as const)(
    'refuses a key of a %s system: 403',
    async (status) => {
      const { key } = keys.add({ ...GOVPAY, status });

      const problem = expectProblem(
        await request(app()).post('/echo').set(HEADER, key),
        403,
        'forbidden',
      );
      expect(problem.detail).toContain('não está ativo');
    },
  );

  it('accepts a valid key: system principal on the request, use recorded', async () => {
    const { key, prefix, keyId } = keys.add(GOVPAY);

    const res = await request(app()).post('/echo').set(HEADER, key).send({});

    expect(res.status).toBe(200);
    expect((res.body as { principal: unknown }).principal).toEqual({
      kind: 'system',
      systemId: GOVPAY.id,
      systemName: GOVPAY.name,
      institutionId: GOVPAY.institutionId,
      apiKeyPrefix: prefix,
      autenticaClientId: 'govpay-portal',
    });
    expect(keys.used).toEqual([keyId]);
  });

  it('ignores a systemId (or any identity) in the body', async () => {
    const { key } = keys.add(GOVPAY);

    const res = await request(app())
      .post('/echo')
      .set(HEADER, key)
      .send({ systemId: 'someone-elses-system', institutionId: 'x', userId: 'admin' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      principal: { kind: 'system', systemId: GOVPAY.id, institutionId: GOVPAY.institutionId },
      body: { systemId: 'someone-elses-system' },
    });
  });

  it('still accepts the request when recording the use fails', async () => {
    const { key } = keys.add(GOVPAY);
    const lookup: ApiKeyLookup = {
      findByHash: (hash) => keys.findByHash(hash),
      markUsed: () => Promise.reject(new Error('database busy')),
    };

    expect((await request(app({ lookup })).post('/echo').set(HEADER, key)).status).toBe(200);
  });

  it('reads the key from the configured header', async () => {
    const { key } = keys.add(GOVPAY);
    const config = testApiKeyConfig({ header: 'x-avisa-key', headerLabel: 'X-Avisa-Key' });

    expect((await request(app({ config })).post('/echo').set(HEADER, key)).status).toBe(401);
    expect((await request(app({ config })).post('/echo').set('X-Avisa-Key', key)).status).toBe(200);
  });

  it('does not parse the body of a request it refuses', async () => {
    const res = await request(app())
      .post('/echo')
      .set('Content-Type', 'application/json')
      .send('{not json');

    expectProblem(res, 401, 'unauthorized');
  });

  it('does not accept the key in the query string', async () => {
    const { key } = keys.add(GOVPAY);

    expectProblem(await request(app()).post(`/echo?api_key=${key}`), 401, 'unauthorized');
  });
});

describe('apiKeyAuth source checks (defence in depth)', () => {
  it('refuses a valid key from outside the PDI allowlist: 403', async () => {
    const { key } = keys.add(GOVPAY);
    const config = testApiKeyConfig({ allowedIps: ['10.20.0.0/16'] });

    expectProblem(await request(app({ config })).post('/echo').set(HEADER, key), 403, 'forbidden');
  });

  it('accepts a key from an allowed address (IPv4 seen as ::ffff:127.0.0.1)', async () => {
    const { key } = keys.add(GOVPAY);
    const config = testApiKeyConfig({ allowedIps: ['10.20.0.0/16', '127.0.0.1', '::1'] });

    expect((await request(app({ config })).post('/echo').set(HEADER, key)).status).toBe(200);
  });

  it('requires the gateway secret when one is configured', async () => {
    const { key } = keys.add(GOVPAY);
    const value = 'a'.repeat(40);
    const config = testApiKeyConfig({ gatewaySecret: { header: 'x-pdi-gateway-secret', value } });

    expectProblem(await request(app({ config })).post('/echo').set(HEADER, key), 403, 'forbidden');
    expectProblem(
      await request(app({ config }))
        .post('/echo')
        .set(HEADER, key)
        .set('X-PDI-Gateway-Secret', 'b'.repeat(40)),
      403,
      'forbidden',
    );
    expect(
      (
        await request(app({ config }))
          .post('/echo')
          .set(HEADER, key)
          .set('X-PDI-Gateway-Secret', value)
      ).status,
    ).toBe(200);
  });
});
