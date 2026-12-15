/**
 * /metrics sources against a real PostgreSQL and pg-boss (T4.4): queue depth, the webhook
 * backlog and the daily-limit usage read from the database, the delivery counters, and a
 * source that fails reported as down instead of failing the scrape.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import { createPool } from '../../src/db/pool.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics, type DeliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import { deliveryStateMachine } from '../../src/modules/deliveries/state-machine.js';
import { createMetrics } from '../../src/modules/metrics/registry.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import { notificationService } from '../../src/modules/notifications/service.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import { pgSuppressionLookup } from '../../src/modules/suppressions/repository.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import { webhookRecorder } from '../../src/modules/webhooks/recorder.js';
import { pgWebhookRepository } from '../../src/modules/webhooks/repository.js';
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { pgBossDeliveryQueue } from '../../src/queue/delivery-queue.js';
import { pgBossWebhookQueue } from '../../src/queue/webhook-queue.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const logs = captureLogs();
let database: TestDatabase;
let pool: pg.Pool;
let queue: QueueRuntime;
let boss: PgBoss;
let counters: DeliveryMetrics;
let principal: SystemPrincipal;
let submitService: ReturnType<typeof notificationService>;

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  const appUrl = database.roles.appUrl;
  const { logger } = logs;

  pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test-metrics', logger });
  queue = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: 'avisa-test-metrics-q',
    logger,
    boss: {},
  });
  queue.start();
  boss = await queue.started();

  await pool.query(
    `INSERT INTO institutions (id, name, status, synced_at) VALUES ('inst-saude', 'Saúde', 'active', now())`,
  );
  const system = await pool.query<{ id: string }>(
    `INSERT INTO systems (name, display_name, institution_id, webhook_url, sms_daily_limit)
     VALUES ('vacinas', 'Vacinas', 'inst-saude', 'https://vacinas.gov.st/avisa', 4) RETURNING id`,
  );
  const systemId = system.rows[0]?.id ?? '';
  const sender = await pool.query<{ id: string }>(
    `INSERT INTO sms_senders (name) VALUES ('GOV.ST') RETURNING id`,
  );
  await pool.query('INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)', [
    systemId,
    sender.rows[0]?.id,
  ]);
  await pool.query('UPDATE systems SET default_sms_sender_id = $1 WHERE id = $2', [
    sender.rows[0]?.id,
    systemId,
  ]);
  principal = {
    kind: 'system',
    systemId,
    systemName: 'vacinas',
    institutionId: 'inst-saude',
    apiKeyPrefix: 'avisa_test0000',
  };

  counters = deliveryMetrics();
  const stateMachine = deliveryStateMachine({
    pool,
    events: deliveryEventBus(logger),
    metrics: counters,
    logger,
    inTransaction: [webhookRecorder(pgWebhookRepository(), pgBossWebhookQueue(queue))],
  });
  submitService = notificationService({
    pool,
    notifications: pgNotificationRepository(pool),
    senders: pgSenderLookup(pool),
    templates: pgTemplateLookup(pool),
    templateService: templateService(),
    suppressions: pgSuppressionLookup(pool),
    stateMachine,
    queue: pgBossDeliveryQueue(queue),
    logger,
    contentRetentionDays: 90,
    metrics: counters,
  });
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await queue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

/** The value of one sample in the exposition text, or undefined. */
function sample(text: string, line: string): number | undefined {
  const found = text.split('\n').find((l) => l.startsWith(`${line} `));
  return found === undefined ? undefined : Number(found.slice(line.length + 1));
}

test('queues, the webhook backlog, daily usage and the counters are exposed', async () => {
  // Three SMS accepted, still queued: 3 of the 4 parts the system may send today.
  for (let i = 0; i < 3; i++) {
    await submitService.submit(principal, randomUUID(), {
      channels: ['sms'],
      recipient: { phone: `+2399900${String(100 + i)}` },
      text: { sms: 'A sua vacina está marcada.' },
    });
  }
  // A pending webhook, as a status change records one.
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM deliveries ORDER BY created_at LIMIT 1`,
  );
  const deliveryId = rows[0]?.id ?? '';
  await deliveryStateMachine({
    pool,
    events: deliveryEventBus(logs.logger),
    metrics: counters,
    logger: logs.logger,
    inTransaction: [webhookRecorder(pgWebhookRepository(), pgBossWebhookQueue(queue))],
  }).transition({ deliveryId, to: 'failed', errorCode: 'UNITEL_HTTP_503', countAttempt: true });

  const metrics = createMetrics({
    logger: logs.logger,
    deliveries: counters,
    pool,
    boss: () => boss,
    limits: {
      requestsPerMinute: 600,
      messagesPerRecipientPerHour: 10,
      smsPartsPerDay: 2000,
      emailsPerDay: 5000,
    },
  });
  const text = await metrics.render();

  expect(sample(text, 'avisa_queue_jobs{queue="deliver-sms",state="ready"}')).toBe(3);
  expect(sample(text, 'avisa_queue_jobs{queue="deliver-email",state="ready"}')).toBe(0);
  expect(sample(text, 'avisa_webhook_dispatches_pending')).toBe(1);
  expect(sample(text, 'avisa_webhook_oldest_pending_seconds')).toBeGreaterThanOrEqual(0);
  // Two SMS still queued (the third failed): 2 of 4 parts.
  expect(sample(text, 'avisa_daily_limit_usage_ratio{system="vacinas",channel="sms"}')).toBe(0.5);
  expect(sample(text, 'avisa_daily_limit_usage_ratio{system="vacinas",channel="email"}')).toBe(0);
  expect(sample(text, 'avisa_deliveries_total{channel="sms",event="queued"}')).toBe(3);
  expect(sample(text, 'avisa_deliveries_total{channel="sms",event="failed"}')).toBe(1);
  for (const source of ['queues', 'webhooks', 'usage']) {
    expect(sample(text, `avisa_metrics_source_up{source="${source}"}`)).toBe(1);
  }
  expect(sample(text, 'avisa_process_resident_memory_bytes')).toBeGreaterThan(0);
  // No ids, recipients or content.
  expect(text).not.toMatch(/\+239|[0-9a-f]{8}-[0-9a-f]{4}-|vacina está/);
}, 30_000);

test('a source that cannot be read is reported down; the scrape still answers', async () => {
  const metrics = createMetrics({
    logger: logs.logger,
    deliveries: deliveryMetrics(),
    pool,
    boss: () => undefined,
    limits: {
      requestsPerMinute: 600,
      messagesPerRecipientPerHour: 10,
      smsPartsPerDay: 2000,
      emailsPerDay: 5000,
    },
    providers: [{ provider: 'unitel', check: () => Promise.reject(new Error('refused')) }],
    emailRate: () => Promise.reject(new Error('gate not started')),
  });
  const text = await metrics.render();
  expect(sample(text, 'avisa_metrics_source_up{source="queues"}')).toBe(0);
  expect(sample(text, 'avisa_metrics_source_up{source="email-rate"}')).toBe(0);
  expect(sample(text, 'avisa_metrics_source_up{source="usage"}')).toBe(1);
  expect(sample(text, 'avisa_provider_up{provider="unitel"}')).toBe(0);
});
