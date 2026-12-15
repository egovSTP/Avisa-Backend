import winston from 'winston';
import { createApp } from '../app.js';
import { refuseAllAuthenticators } from '../auth/index.js';
import { createFeatures, documentationOnlyDeps } from '../features.js';
import { createLogger } from '../logging/logger.js';
import { pdiDefinition } from './pdi-definition.js';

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

test('only the system resources are published, with application tokens and the API key header', async () => {
  const definition = pdiDefinition(await avisaOpenApi(), OPTIONS);
  const paths = definition.paths as Record<string, Record<string, Json>>;

  expect(Object.keys(paths).sort()).toEqual(['/notifications', '/notifications/{id}']);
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
