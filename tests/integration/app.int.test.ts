/**
 * The Express skeleton end to end, through supertest: request ids, problem+json errors,
 * validation, OpenAPI and logging. No database is involved here; the readiness checks
 * against a real PostgreSQL are in health.int.test.ts.
 */
import request from 'supertest';
import { createApp, type AppDeps, type Feature } from '../../src/app.js';
import type { Env } from '../../src/config/env.js';
import { ConflictError } from '../../src/http/errors.js';
import type { Problem } from '../../src/http/problem.js';
import { z } from '../../src/http/zod.js';
import { validate } from '../../src/middleware/validate.js';
import { fakeAuthenticators, govpayPrincipal } from '../support/auth.js';
import { captureLogs, type CapturedLogs } from './support/logs.js';

interface OpenApiDocument {
  paths: Record<string, unknown>;
  components: { schemas: Record<string, unknown> };
}

const PROBLEM_JSON = /^application\/problem\+json/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const params = z.object({ id: z.uuid() });
const query = z.object({ dryRun: z.enum(['true', 'false']).default('false') });
const body = z
  .strictObject({
    to: z.string().min(7),
    channel: z.enum(['sms', 'email']),
    text: z.string().max(20),
  })
  .openapi('TestMessage');

/** Routes that exist only in these tests, plugged in the way features will be. */
const testFeature: Feature = {
  basePath: '/test',
  access: 'pdi',
  register(router, openapi) {
    openapi.registerPath({
      method: 'post',
      path: '/test/{id}/messages',
      request: {
        params,
        query,
        body: { content: { 'application/json': { schema: body } } },
      },
      responses: { 202: { description: 'Aceite.' } },
    });
    router.post('/:id/messages', validate({ params, query, body }), (req, res) => {
      // Typed from the schemas: params.id is a string, query.dryRun has its default.
      res
        .status(202)
        .json({ id: req.params.id, dryRun: req.query.dryRun, channel: req.body.channel });
    });
    router.get('/conflict', () => {
      throw new ConflictError('Já existe uma notificação com esta chave de idempotência.');
    });
    router.get('/zod', () => {
      z.object({ count: z.number() }).parse({ count: 'many' });
    });
    router.get('/crash', () => {
      return Promise.reject(new Error('lost the connection to 9912345'));
    });
  },
};

let logs: CapturedLogs;

/** Authentication has its own tests (src/auth); here every request is this system. */
const SYSTEM = govpayPrincipal();

function build(overrides: Partial<AppDeps> = {}, nodeEnv: Env['NODE_ENV'] = 'test') {
  logs = captureLogs();
  return createApp({
    nodeEnv,
    logger: logs.logger,
    readiness: [{ name: 'database', check: () => Promise.resolve() }],
    authenticators: fakeAuthenticators(SYSTEM),
    features: [testFeature],
    ...overrides,
  });
}

describe('request id', () => {
  it('echoes the X-Request-Id the PDI sends', async () => {
    const res = await request(build()).get('/health/live').set('X-Request-Id', 'pdi-7f3a.91:22');

    expect(res.headers['x-request-id']).toBe('pdi-7f3a.91:22');
  });

  it('makes one when there is none, or when the one sent is not acceptable', async () => {
    const app = build();
    const none = await request(app).get('/health/live');
    const unsafe = await request(app).get('/health/live').set('X-Request-Id', 'a b\tc'.repeat(40));

    expect(none.headers['x-request-id']).toMatch(UUID);
    expect(unsafe.headers['x-request-id']).toMatch(UUID);
  });

  it('puts the request id on every log line of the request', async () => {
    await request(build()).get('/nowhere').set('X-Request-Id', 'req-42');

    const lines = logs.lines();
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const line of lines) {
      expect(line.requestId).toBe('req-42');
    }
  });
});

describe('unknown routes', () => {
  it('answers 404 problem+json', async () => {
    const res = await request(build()).get('/nowhere?x=1').set('X-Request-Id', 'req-404');

    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(PROBLEM_JSON);
    expect(res.body).toEqual({
      type: 'urn:avisa:problem:not-found',
      title: 'Recurso não encontrado',
      status: 404,
      detail: 'Não existe nenhum recurso em GET /nowhere.',
      instance: '/nowhere',
      requestId: 'req-404',
    });
  });
});

describe('validation', () => {
  const ID = '3fa85f64-5717-4562-b3fc-2c963f66afa6';

  it('answers 400 with every failing field of params, query and body, in pt-PT', async () => {
    const res = await request(build())
      .post('/test/not-a-uuid/messages?dryRun=maybe')
      .send({ channel: 'fax', text: 'muito mais do que vinte caracteres', extra: true });

    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(PROBLEM_JSON);
    expect(res.body).toMatchObject({
      type: 'urn:avisa:problem:validation-error',
      title: 'Os dados do pedido não são válidos',
      status: 400,
      instance: '/test/not-a-uuid/messages',
    });
    expect((res.body as Problem).errors).toEqual(
      expect.arrayContaining([
        { location: 'params', pointer: '/id', detail: 'Tem de ser um UUID válido.' },
        {
          location: 'query',
          pointer: '/dryRun',
          detail: 'Valor não aceite. Valores aceites: true, false.',
        },
        { location: 'body', pointer: '/to', detail: 'Campo obrigatório.' },
        {
          location: 'body',
          pointer: '/channel',
          detail: 'Valor não aceite. Valores aceites: sms, email.',
        },
        { location: 'body', pointer: '/text', detail: 'Tem de ter no máximo 20 caracteres.' },
        { location: 'body', pointer: '/extra', detail: 'Campo não reconhecido.' },
      ]),
    );
    expect((res.body as Problem).errors).toHaveLength(6);
  });

  it('passes the parsed values, with defaults, to the handler', async () => {
    const res = await request(build())
      .post(`/test/${ID}/messages`)
      .send({ to: '+2399912345', channel: 'sms', text: 'Olá' });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ id: ID, dryRun: 'false', channel: 'sms' });
  });

  it('maps a ZodError thrown by a handler to 400 with the failing fields', async () => {
    const res = await request(build()).get('/test/zod');

    expect(res.status).toBe(400);
    expect((res.body as Problem).errors).toEqual([
      { pointer: '/count', detail: expect.any(String) as string },
    ]);
  });

  it('answers 400 to malformed JSON', async () => {
    const res = await request(build())
      .post(`/test/${ID}/messages`)
      .set('Content-Type', 'application/json')
      .send('{"to": ');

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      type: 'urn:avisa:problem:bad-request',
      detail: 'O corpo do pedido não é JSON válido.',
    });
  });

  it('answers 413 to a body over 256 KB', async () => {
    const res = await request(build())
      .post(`/test/${ID}/messages`)
      .send({ to: '+2399912345', channel: 'sms', text: 'x'.repeat(300 * 1024) });

    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ type: 'urn:avisa:problem:payload-too-large', status: 413 });
  });
});

describe('errors', () => {
  it('turns a thrown AppError into its problem+json', async () => {
    const res = await request(build()).get('/test/conflict');

    expect(res.status).toBe(409);
    expect(res.headers['content-type']).toMatch(PROBLEM_JSON);
    expect(res.body).toEqual({
      type: 'urn:avisa:problem:conflict',
      title: 'Conflito com o estado atual',
      status: 409,
      detail: 'Já existe uma notificação com esta chave de idempotência.',
      instance: '/test/conflict',
      requestId: expect.stringMatching(UUID) as string,
    });
  });

  it('hides the cause of an unexpected error in production', async () => {
    const res = await request(build({}, 'production')).get('/test/crash');

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      type: 'urn:avisa:problem:internal-error',
      title: 'Erro interno',
    });
    expect(JSON.stringify(res.body)).not.toMatch(/stack|lost the connection|at /);
  });

  it('shows the stack of an unexpected error outside production', async () => {
    const res = await request(build({}, 'development')).get('/test/crash');

    expect(res.status).toBe(500);
    expect((res.body as Problem).debug).toMatchObject({
      message: 'lost the connection to 9912345',
      stack: expect.stringContaining('Error: lost the connection') as string,
    });
  });

  it('logs an unexpected error with its stack, redacted', async () => {
    await request(build({}, 'production')).get('/test/crash');

    const failure = logs.lines().find((line) => line.message === 'request failed');
    expect(failure?.level).toBe('error');
    expect(failure?.error).toMatchObject({
      message: 'lost the connection to 99***45',
      stack: expect.stringContaining('99***45') as string,
    });
    expect(logs.text()).not.toContain('9912345');
  });
});

describe('logging', () => {
  it('logs each request without its body, and masks what it does log', async () => {
    await request(build())
      .post('/test/3fa85f64-5717-4562-b3fc-2c963f66afa6/messages?to=9912345')
      .set('Authorization', 'Bearer secret-token')
      .send({ to: '+2399912345', channel: 'sms', text: 'Código 482913' });

    const completed = logs.lines().find((line) => line.message === 'request completed');
    expect(completed).toMatchObject({
      method: 'POST',
      path: '/test/3fa85f64-5717-4562-b3fc-2c963f66afa6/messages?to=99***45',
      status: 202,
      durationMs: expect.any(Number) as number,
    });
    const text = logs.text();
    expect(text).not.toContain('482913');
    expect(text).not.toContain('2399912345');
    expect(text).not.toContain('secret-token');
  });
});

describe('security headers', () => {
  it('sets the helmet headers', async () => {
    const res = await request(build()).get('/health/live');

    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('OpenAPI', () => {
  it('serves an OpenAPI 3.1 document titled Avisa, generated from the zod schemas', async () => {
    const res = await request(build()).get('/openapi.json');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ openapi: '3.1.0', info: { title: 'Avisa' } });
    const doc = res.body as OpenApiDocument;
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining(['/health/live', '/health/ready', '/test/{id}/messages']),
    );
    expect(doc.components.schemas.TestMessage).toMatchObject({
      type: 'object',
      required: ['to', 'channel', 'text'],
      additionalProperties: false,
    });
    expect(doc.components.schemas.Problem).toBeDefined();
  });
});

describe('Swagger UI', () => {
  it('serves the page and its assets at /docs, loading /openapi.json', async () => {
    const app = build({ apiDocs: true });

    const page = await request(app).get('/docs/');
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(page.text).toContain('<title>Avisa — API</title>');
    // helmet's Content-Security-Policy allows scripts from this origin only: the page must
    // load every script from a file here, none inline and none from elsewhere.
    expect(page.headers['content-security-policy']).toContain("script-src 'self'");
    const scripts = page.text.match(/<script[^>]*>/g) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const tag of scripts) expect(tag).toMatch(/src="\.\/[\w.-]+\.js"/);

    const init = await request(app).get('/docs/swagger-ui-init.js');
    expect(init.status).toBe(200);
    expect(init.text).toContain('"url": "/openapi.json"');

    const bundle = await request(app).get('/docs/swagger-ui-bundle.js');
    expect(bundle.status).toBe(200);
  });

  it('serves the integration view at /docs/integracao, with its own document', async () => {
    const app = build({ apiDocs: true });

    const page = await request(app).get('/docs/integracao/');
    expect(page.status).toBe(200);
    expect(page.text).toContain('<title>Avisa — integração</title>');

    const init = await request(app).get('/docs/integracao/swagger-ui-init.js');
    expect(init.status).toBe(200);
    expect(init.text).toContain('Avisa — integração');
    expect(init.text).not.toContain('"url": "/openapi.json"');
    expect(init.text).not.toMatch(/"\/admin\//);
  });

  it('is not served unless enabled', async () => {
    const res = await request(build()).get('/docs/');

    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(PROBLEM_JSON);
  });
});

describe('health without dependencies', () => {
  it('reports live', async () => {
    const res = await request(build()).get('/health/live');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('reports not ready while shutting down', async () => {
    const res = await request(build({ isShuttingDown: () => true })).get('/health/ready');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      type: 'urn:avisa:problem:service-unavailable',
      detail: 'O serviço está a encerrar.',
    });
  });

  it('reports not ready when a check takes too long', async () => {
    const hanging = { name: 'queue', check: () => new Promise<void>(() => undefined) };
    const res = await request(build({ readiness: [hanging] })).get('/health/ready');

    expect(res.status).toBe(503);
    expect((res.body as Problem).checks).toEqual({ queue: 'down' });
  });
});
