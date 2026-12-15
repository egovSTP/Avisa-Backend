import request from 'supertest';
import winston from 'winston';
import { createApp } from '../../app.js';
import { refuseAllAuthenticators } from '../../auth/index.js';
import { createLogger } from '../../logging/logger.js';

const TOKEN = 'p'.repeat(40);
const metrics = {
  contentType: 'text/plain; version=0.0.4; charset=utf-8',
  render: () => Promise.resolve('avisa_deliveries_total{channel="sms",event="queued"} 7\n'),
};

function app(token: string | undefined) {
  return createApp({
    nodeEnv: 'production',
    logger: createLogger({
      level: 'error',
      service: 'test',
      // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
      transports: [new winston.transports.Console({ silent: true })],
    }),
    readiness: [],
    authenticators: refuseAllAuthenticators(),
    metrics: { metrics, token },
  });
}

test('without METRICS_TOKEN the API has no /metrics', async () => {
  const response = await request(app(undefined))
    .get('/metrics')
    .set('Authorization', `Bearer ${TOKEN}`);
  expect(response.status).toBe(404);
});

test('a missing or wrong token gets 401 problem+json, in Portuguese', async () => {
  const missing = await request(app(TOKEN)).get('/metrics');
  expect(missing.status).toBe(401);
  expect(missing.headers['content-type']).toMatch(/^application\/problem\+json/);
  expect(missing.headers['www-authenticate']).toBe('Bearer realm="avisa-metrics"');
  expect(missing.body).toMatchObject({
    type: 'urn:avisa:problem:unauthorized',
    detail: 'Credenciais de métricas em falta ou inválidas.',
  });
  const wrong = await request(app(TOKEN)).get('/metrics').set('Authorization', 'Bearer nope');
  expect(wrong.status).toBe(401);
});

test('Prometheus with the token gets the metrics', async () => {
  const response = await request(app(TOKEN))
    .get('/metrics')
    .set('Authorization', `Bearer ${TOKEN}`);
  expect(response.status).toBe(200);
  expect(response.headers['content-type']).toMatch(/^text\/plain/);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.text).toContain('avisa_deliveries_total{channel="sms",event="queued"} 7');
});

test('/metrics is not in the OpenAPI document', async () => {
  const response = await request(app(TOKEN)).get('/openapi.json');
  expect(Object.keys((response.body as { paths: object }).paths)).not.toContain('/metrics');
});
