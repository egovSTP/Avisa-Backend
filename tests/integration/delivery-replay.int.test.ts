/**
 * Replay of failed deliveries (T4.4, ADR 0008) against a real PostgreSQL and pg-boss: an
 * SMS that failed during an "outage" is put back in the queue by an operator, recorded as
 * a replayed event with its webhook, and then sent by the worker's processor. Deliveries
 * the provider may have, whose content was purged, or whose system is no longer active
 * are left alone.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { PgBoss } from 'pg-boss';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import { fakeChannelHandler } from '../../src/channels/fake.js';
import type { HandlerResult } from '../../src/channels/handler.js';
import { createPool } from '../../src/db/pool.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import {
  DeliveryRetryError,
  deliveryProcessor,
  type DeliveryProcessor,
} from '../../src/modules/deliveries/processor.js';
import {
  deliveryReplayer,
  replayDetail,
  type ReplayFilter,
  type Replayer,
} from '../../src/modules/deliveries/replay.js';
import { pgDeliveryRepository } from '../../src/modules/deliveries/repository.js';
import {
  deliveryStateMachine,
  type DeliveryStateMachine,
} from '../../src/modules/deliveries/state-machine.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import { notificationService } from '../../src/modules/notifications/service.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import { pgSuppressionLookup } from '../../src/modules/suppressions/repository.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import { webhookRecorder } from '../../src/modules/webhooks/recorder.js';
import { pgWebhookRepository } from '../../src/modules/webhooks/repository.js';
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import {
  DELIVERY_QUEUES,
  pgBossDeliveryQueue,
  type DeliveryJob,
} from '../../src/queue/delivery-queue.js';
import { pgBossWebhookQueue } from '../../src/queue/webhook-queue.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const MAX_ATTEMPTS = 3;
const logs = captureLogs();
let database: TestDatabase;
let pool: pg.Pool;
let queue: QueueRuntime;
let boss: PgBoss;
let stateMachine: DeliveryStateMachine;
let processor: DeliveryProcessor;
let replayer: Replayer;
let active: SystemPrincipal;
let suspended: SystemPrincipal;
let submitService: ReturnType<typeof notificationService>;

/** What the fake "Unitel" answers: an outage first, then it accepts. */
let provider: () => HandlerResult = () => ({ outcome: 'sent', providerRef: randomUUID() });

let nextPhone = 30_000;
function phone(): string {
  nextPhone += 1;
  return `+23999${String(nextPhone)}`;
}

async function insertSystem(name: string, sender: string): Promise<SystemPrincipal> {
  const system = await pool.query<{ id: string }>(
    `INSERT INTO systems (name, display_name, institution_id, webhook_url)
     VALUES ($1, $1, 'inst-financas', 'https://sistema.gov.st/avisa') RETURNING id`,
    [name],
  );
  const systemId = system.rows[0]?.id ?? '';
  await pool.query('INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)', [
    systemId,
    sender,
  ]);
  await pool.query('UPDATE systems SET default_sms_sender_id = $1 WHERE id = $2', [
    sender,
    systemId,
  ]);
  return {
    kind: 'system',
    systemId,
    systemName: name,
    institutionId: 'inst-financas',
    apiKeyPrefix: 'avisa_test0000',
  };
}

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  const appUrl = database.roles.appUrl;
  const { logger } = logs;

  pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test-replay', logger });
  queue = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: 'avisa-test-replay-q',
    logger,
  });
  queue.start();
  boss = await queue.started();

  await pool.query(
    `INSERT INTO institutions (id, name, status, synced_at) VALUES ('inst-financas', 'Finanças', 'active', now())`,
  );
  const sender = await pool.query<{ id: string }>(
    `INSERT INTO sms_senders (name) VALUES ('GOV.ST') RETURNING id`,
  );
  const senderId = sender.rows[0]?.id ?? '';
  active = await insertSystem('impostos', senderId);
  suspended = await insertSystem('licencas', senderId);

  const metrics = deliveryMetrics();
  stateMachine = deliveryStateMachine({
    pool,
    events: deliveryEventBus(logger),
    metrics,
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
    metrics,
  });
  processor = deliveryProcessor({
    pool,
    repository: pgDeliveryRepository(),
    stateMachine,
    handlers: { sms: fakeChannelHandler('sms', { decide: () => provider() }) },
    metrics,
    logger,
    maxAttempts: { sms: MAX_ATTEMPTS, email: MAX_ATTEMPTS, inapp: MAX_ATTEMPTS },
  });
  replayer = deliveryReplayer({ pool, stateMachine, queue, logger });
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await queue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

/** Runs every ready job of the SMS queue once through the processor, as a worker would. */
async function workSmsQueue(): Promise<string[]> {
  const outcomes: string[] = [];
  for (;;) {
    const jobs = await boss.fetch<DeliveryJob>(DELIVERY_QUEUES.sms, {
      batchSize: 50,
      includeMetadata: true,
    });
    if (jobs.length === 0) return outcomes;
    for (const job of jobs) {
      try {
        outcomes.push(
          await processor.process({
            id: job.id,
            data: job.data,
            retryCount: job.retryCount,
            retryLimit: job.retryLimit,
            signal: new AbortController().signal,
          }),
        );
        await boss.complete(DELIVERY_QUEUES.sms, job.id);
      } catch (error) {
        if (!(error instanceof DeliveryRetryError)) throw error;
        outcomes.push('retry');
        await boss.fail(DELIVERY_QUEUES.sms, job.id);
      }
    }
  }
}

/** An SMS that failed for good during an outage (the provider refused it, no reference). */
async function failedSms(principal: SystemPrincipal = active): Promise<string> {
  provider = () => ({ outcome: 'failed', errorCode: 'UNITEL_HTTP_503' });
  const { notification } = await submitService.submit(principal, randomUUID(), {
    channels: ['sms'],
    recipient: { phone: phone() },
    text: { sms: 'O seu pagamento foi recebido.' },
  });
  await workSmsQueue();
  const { rows } = await pool.query<{ id: string; status: string }>(
    'SELECT id, status FROM deliveries WHERE notification_id = $1',
    [notification.id],
  );
  expect(rows[0]?.status).toBe('failed');
  return rows[0]?.id ?? '';
}

function window(): ReplayFilter {
  return {
    since: new Date(Date.now() - 60_000),
    until: new Date(Date.now() + 60_000),
    channel: 'sms',
    limit: 100,
  };
}

async function resetFailures(): Promise<void> {
  // Each test sees only its own failures: older ones are moved out of the window.
  await pool
    .query(
      `UPDATE deliveries SET failed_at = failed_at - interval '1 day'
                     WHERE status = 'failed'`,
    )
    .catch(() => undefined);
}

beforeEach(resetFailures);

test('a failed SMS is replayed: queued again, recorded, its webhook queued, then sent', async () => {
  const deliveryId = await failedSms();
  const pendingBefore = await pool.query<{ sms_parts: number }>(
    'SELECT sms_parts FROM usage_pending WHERE system_id = $1',
    [active.systemId],
  );

  const preview = await replayer.preview(window());
  expect(preview.eligible.map((c) => c.deliveryId)).toEqual([deliveryId]);
  expect(preview.eligible[0]).toMatchObject({
    systemName: 'impostos',
    lastError: 'UNITEL_HTTP_503',
  });

  const result = await replayer.replay(window(), { operator: 'ops.joana', reason: 'Unitel INC-1' });
  expect(result).toEqual({ replayed: 1, skipped: 0 });

  const delivery = await pool.query<{
    status: string;
    attempts: number;
    failed_at: Date | null;
    last_error: string | null;
  }>('SELECT status, attempts, failed_at, last_error FROM deliveries WHERE id = $1', [deliveryId]);
  expect(delivery.rows[0]).toEqual({
    status: 'queued',
    attempts: 0,
    failed_at: null,
    last_error: null,
  });

  const events = await pool.query<{
    from_status: string | null;
    to_status: string;
    kind: string;
    detail: string | null;
  }>(
    `SELECT from_status, to_status, kind, detail FROM delivery_events
      WHERE delivery_id = $1 ORDER BY id`,
    [deliveryId],
  );
  expect(events.rows).toEqual([
    { from_status: null, to_status: 'queued', kind: 'status_change', detail: null },
    {
      from_status: 'queued',
      to_status: 'failed',
      kind: 'status_change',
      detail: 'UNITEL_HTTP_503',
    },
    {
      from_status: 'failed',
      to_status: 'queued',
      kind: 'replayed',
      detail: 'replayed by ops.joana: Unitel INC-1',
    },
  ]);

  const webhooks = await pool.query<{ to_status: string }>(
    `SELECT e.to_status FROM webhook_dispatches w JOIN delivery_events e ON e.id = w.delivery_event_id
      WHERE e.delivery_id = $1 ORDER BY e.id`,
    [deliveryId],
  );
  expect(webhooks.rows.map((r) => r.to_status)).toEqual(['failed', 'queued']);

  // Queued again, so its parts count against the system's pending usage once more.
  const pendingAfter = await pool.query<{ sms_parts: number }>(
    'SELECT sms_parts FROM usage_pending WHERE system_id = $1',
    [active.systemId],
  );
  expect(pendingAfter.rows[0]?.sms_parts).toBe((pendingBefore.rows[0]?.sms_parts ?? 0) + 1);

  // The provider is back: the worker sends it on the replayed job.
  provider = () => ({ outcome: 'sent', providerRef: randomUUID(), parts: 1 });
  expect(await workSmsQueue()).toEqual(['sent']);
  const sent = await pool.query<{ status: string; attempts: number }>(
    'SELECT status, attempts FROM deliveries WHERE id = $1',
    [deliveryId],
  );
  expect(sent.rows[0]).toEqual({ status: 'sent', attempts: 1 });

  // Nothing left to replay; a second run changes nothing.
  expect(await replayer.replay(window(), { operator: 'ops.joana', reason: 'again' })).toEqual({
    replayed: 0,
    skipped: 0,
  });
});

test('deliveries the provider may have, purged ones and inactive systems are left alone', async () => {
  const ambiguous = await failedSms();
  await pool.query('UPDATE deliveries SET ambiguous_attempts = 1 WHERE id = $1', [ambiguous]);
  const referenced = await failedSms();
  await pool.query(`UPDATE deliveries SET provider_reference = 'ref-1' WHERE id = $1`, [
    referenced,
  ]);
  const purged = await failedSms();
  // What the retention purge leaves (avisa_app may not write the content table itself).
  const owner = new pg.Client({ connectionString: database.roles?.migratorUrl });
  await owner.connect();
  try {
    await owner.query(
      `UPDATE notification_contents SET sms_text = NULL, variables = NULL, purged_at = now()
        WHERE notification_id = (SELECT notification_id FROM deliveries WHERE id = $1)`,
      [purged],
    );
  } finally {
    await owner.end();
  }
  await failedSms(suspended);
  await pool.query(`UPDATE systems SET status = 'suspended' WHERE id = $1`, [suspended.systemId]);
  const eligible = await failedSms();

  const preview = await replayer.preview(window());
  expect(preview.eligible.map((c) => c.deliveryId)).toEqual([eligible]);
  expect(preview.excluded).toEqual({
    'provider-may-have-it': 2,
    'content-purged': 1,
    'system-not-active': 1,
  });

  // The state machine refuses them too, whatever list it is handed.
  const refused = await pool.connect();
  try {
    await refused.query('BEGIN');
    expect(await stateMachine.reopenIn(refused, { deliveryId: ambiguous, detail: 'x' })).toEqual({
      kind: 'refused',
      reason: 'provider-may-have-it',
    });
    expect(
      await stateMachine.reopenIn(refused, { deliveryId: eligible, detail: 'x' }),
    ).toMatchObject({
      kind: 'applied',
    });
    expect(await stateMachine.reopenIn(refused, { deliveryId: eligible, detail: 'x' })).toEqual({
      kind: 'refused',
      reason: 'not-failed',
    });
  } finally {
    await refused.query('ROLLBACK');
    refused.release();
  }

  await pool.query(`UPDATE systems SET status = 'active' WHERE id = $1`, [suspended.systemId]);
});

test('the limit caps one run; the rest is reported and replayed by the next', async () => {
  const first = await failedSms();
  const second = await failedSms();
  const preview = await replayer.preview({ ...window(), limit: 1 });
  expect(preview.eligible.map((c) => c.deliveryId)).toEqual([first]);
  expect(preview.beyondLimit).toBe(1);
  await replayer.replay({ ...window(), limit: 1 }, { operator: 'ops', reason: 'batch one' });
  const next = await replayer.preview(window());
  expect(next.eligible.map((c) => c.deliveryId)).toEqual([second]);
});

test('the event detail is one short line', () => {
  expect(replayDetail(' ops.joana\n', 'Unitel\tINC-1 ')).toBe(
    'replayed by ops.joana: Unitel INC-1',
  );
  expect(replayDetail('x', 'y'.repeat(500))).toHaveLength(200);
});
