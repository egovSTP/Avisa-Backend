/**
 * /health/live and /health/ready against a real PostgreSQL and a real pg-boss, never
 * mocks (support/database.ts: Testcontainers, or TEST_DATABASE_URL). The pg-boss schema
 * is installed beforehand, the way a migration will install it: the queue runtime itself
 * never creates it.
 */
import pg from 'pg';
import { getConstructionPlans } from 'pg-boss';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../../src/app.js';
import { refuseAllAuthenticators } from '../../src/auth/index.js';
import { createPool, databaseCheck } from '../../src/db/pool.js';
import type { Problem } from '../../src/http/problem.js';
import {
  createQueueRuntime,
  PGBOSS_SCHEMA,
  queueCheck,
  type QueueRuntime,
} from '../../src/queue/boss.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';

const { logger } = captureLogs();

let database: TestDatabase;
let pool: pg.Pool;
let queue: QueueRuntime;
let app: Express;

beforeAll(async () => {
  database = await startTestDatabase();
  const databaseUrl = database.url;

  const admin = new pg.Client({ connectionString: databaseUrl });
  await admin.connect();
  await admin.query(getConstructionPlans(PGBOSS_SCHEMA));
  await admin.end();

  pool = createPool({ databaseUrl, applicationName: 'avisa-test', logger });
  queue = createQueueRuntime({ databaseUrl, applicationName: 'avisa-test-queue', logger });
  queue.start();
  await queue.started();

  app = createApp({
    nodeEnv: 'test',
    logger,
    readiness: [databaseCheck(pool), queueCheck(queue)],
    authenticators: refuseAllAuthenticators(),
  });
}, DATABASE_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await queue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

describe('health with PostgreSQL and pg-boss', () => {
  it('reports live', async () => {
    const res = await request(app).get('/health/live');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('reports ready when the database answers and pg-boss has started', async () => {
    const res = await request(app).get('/health/ready');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', checks: { database: 'up', queue: 'up' } });
  });

  it('reports not ready while pg-boss cannot start because its schema is missing', async () => {
    const notInstalled = createQueueRuntime({
      databaseUrl: database.url,
      applicationName: 'avisa-test-missing',
      logger,
      schema: 'pgboss_not_installed',
      retryDelayMs: 100,
    });
    notInstalled.start();
    try {
      const res = await request(
        createApp({
          nodeEnv: 'test',
          logger,
          readiness: [databaseCheck(pool), queueCheck(notInstalled)],
          authenticators: refuseAllAuthenticators(),
        }),
      ).get('/health/ready');

      expect(res.status).toBe(503);
      expect((res.body as Problem).checks).toEqual({ database: 'up', queue: 'down' });
      // The runtime must not have created the schema itself (migrate: false).
      const { rows } = await pool.query(
        "SELECT 1 FROM pg_namespace WHERE nspname = 'pgboss_not_installed'",
      );
      expect(rows).toHaveLength(0);
    } finally {
      await notInstalled.stop();
    }
  });

  // Last: it takes the database away.
  it('reports not ready, as problem+json, when the database is down', async () => {
    await database.takeDown();

    const started = Date.now();
    const res = await request(app).get('/health/ready');

    expect(res.status).toBe(503);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body).toMatchObject({
      type: 'urn:avisa:problem:service-unavailable',
      title: 'Serviço indisponível',
      status: 503,
      detail: 'Uma ou mais dependências não estão disponíveis.',
      checks: { database: 'down' },
    });
    // The check gives up after its timeout instead of hanging the probe.
    expect(Date.now() - started).toBeLessThan(5_000);

    const live = await request(app).get('/health/live');
    expect(live.status).toBe(200);
  });
});
