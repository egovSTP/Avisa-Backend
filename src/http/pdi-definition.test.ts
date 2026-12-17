import winston from 'winston';
import { createApp } from '../app.js';
import { refuseAllAuthenticators } from '../auth/index.js';
import { createFeatures, documentationOnlyDeps } from '../features.js';
import { createLogger } from '../logging/logger.js';
import { integrationDefinition, pdiDefinition } from './pdi-definition.js';

type Json = Record<string, unknown>;

/** Avisa's real OpenAPI document, as GET /openapi.json serves it. */
async function avisaOpenApi(): Promise<Json> {
  const logger = createLogger({
    level: 'error',
    service: 'test',
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    transports: [new winston.transports.Console({ silent: true })],
  });
  const app = createApp({
    nodeEnv: 'production',
    logger,
    readiness: [],
    authenticators: refuseAllAuthenticators(),
    features: createFeatures(documentationOnlyDeps()),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((done) => server.once('listening', done));
  try {
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const res = await fetch(`http://127.0.0.1:${String(port)}/openapi.json`);
    return (await res.json()) as Json;
  } finally {
    server.close();
  }
}

const OPTIONS = { productionEndpoint: 'https://avisa-lb.inic.internal/' };

test('the system and portal resources are published, with application tokens and the API key header', async () => {
  const definition = pdiDefinition(await avisaOpenApi(), OPTIONS);
  const paths = definition.paths as Record<string, Record<string, Json>>;

  expect(Object.keys(paths).sort()).toEqual([
    '/me/notifications',
    '/me/notifications/read-all',
    '/me/notifications/stream',
    '/me/notifications/unread-count',
    '/me/notifications/{id}',
    '/me/notifications/{id}/read',
    '/notifications',
    '/notifications/{id}',
  ]);
  expect(definition['x-wso2-basePath']).toBe('/avisa/1.0.0');
  expect(definition['x-wso2-production-endpoints']).toEqual({
    urls: ['https://avisa-lb.inic.internal'],
    type: 'http',
  });
  expect(definition.info).toMatchObject({ title: 'Avisa', version: '1.0.0' });

  for (const operation of [paths['/notifications']?.post, paths['/notifications/{id}']?.get]) {
    expect(operation).toMatchObject({
      'x-auth-type': 'Application',
      'x-throttling-tier': 'Unlimited',
    });
    expect(operation?.security).toBeUndefined();
    expect(operation?.parameters).toContainEqual(
      expect.objectContaining({ name: 'X-API-Key', in: 'header', required: true }),
    );
  }
});

test("every /me operation asks for the person's token as well as the API key", async () => {
  const paths = pdiDefinition(await avisaOpenApi(), OPTIONS).paths as Record<
    string,
    Record<string, Json>
  >;
  const operations = Object.entries(paths)
    .filter(([path]) => path.startsWith('/me/'))
    .flatMap(([, item]) => Object.values(item));
  expect(operations).toHaveLength(7);
  for (const operation of operations) {
    const headers = (operation.parameters as Json[])
      .filter((p) => p.in === 'header' && p.required === true)
      .map((p) => p.name);
    expect(headers).toEqual(expect.arrayContaining(['X-API-Key', 'X-User-Token']));
    expect(operation).toMatchObject({ 'x-auth-type': 'Application' });
    expect(operation.security).toBeUndefined();
  }
  // The stream keeps its resume header; /notifications does not ask for a person's token.
  expect(
    (paths['/me/notifications/stream']?.get?.parameters as Json[]).map((p) => p.name),
  ).toContain('Last-Event-ID');
  expect(JSON.stringify(paths['/notifications'])).not.toContain('X-User-Token');
});

test('nothing of the admin API or the session reaches the PDI', async () => {
  const text = JSON.stringify(pdiDefinition(await avisaOpenApi(), OPTIONS));
  expect(text).not.toMatch(/\/admin|\/auth|\/health|__Host-avisa-session|"Session"/);
  const components = (pdiDefinition(await avisaOpenApi(), OPTIONS).components ?? {}) as Json;
  expect(components.securitySchemes).toBeUndefined();
  // Every reference left points at a component that is still there.
  for (const [, ref] of text.matchAll(/"\$ref":"#\/components\/([^"]+)"/g)) {
    const [kind = '', name = ''] = (ref ?? '').split('/');
    expect((components[kind] as Json | undefined)?.[name]).toBeDefined();
  }
});

test('an operation that is not behind the API key is refused, not published open', () => {
  const openapi = {
    openapi: '3.1.0',
    info: { title: 'Avisa', version: '0.1.0' },
    paths: { '/notifications': { post: { responses: {} } } },
    components: {},
  };
  expect(() => pdiDefinition(openapi, OPTIONS)).toThrow('POST /notifications is not secured');
});

test('a security scheme that is not a header cannot be passed through', () => {
  const openapi = {
    openapi: '3.1.0',
    info: { title: 'Avisa', version: '0.1.0' },
    paths: {
      '/notifications': { post: { security: [{ ApiKey: [] }], responses: {} } },
      '/me/notifications': { get: { security: [{ ApiKey: [], Cookie: [] }], responses: {} } },
    },
    components: {
      securitySchemes: {
        ApiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
        Cookie: { type: 'apiKey', in: 'cookie', name: 'c' },
      },
    },
  };
  expect(() => pdiDefinition(openapi, OPTIONS)).toThrow('security scheme Cookie is not a header');
});

test('the integration view has the PDI paths only, without the WSO2 import settings', async () => {
  const openapi = await avisaOpenApi();
  const view = integrationDefinition(openapi);
  const pdi = pdiDefinition(openapi, OPTIONS);
  expect(Object.keys(view.paths as Json)).toEqual(Object.keys(pdi.paths as Json));
  expect(Object.keys(view.paths as Json).every((p) => /^\/(notifications|me)(\/|$)/.test(p))).toBe(
    true,
  );
  expect(Object.keys(view).some((key) => key.startsWith('x-wso2'))).toBe(false);
  expect(JSON.stringify(view)).not.toMatch(/"\/(admin|auth)\//);
  expect(view.components).toEqual(pdi.components);
});

test('the integration view does not throw for an app with only some features', () => {
  const view = integrationDefinition({ openapi: '3.1.0', info: {}, paths: {} });
  expect(view.paths).toEqual({});
});
