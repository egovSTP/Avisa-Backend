/**
 * Delivery confirmation (T2.3) against the Unitel simulator and a real PostgreSQL: SMS
 * sent through the real handler and worker, then settled by a delivery report
 * (settle()) or left unconfirmed when the window ends (sweepUnconfirmed()).
 *
 * Unitel has no delivery report yet (docs/providers/unitel/review.md, gap 1): the reports
 * here are what a future Unitel adapter would hand to settle(), matched on the SerialNo
 * the simulator accepted.
 */
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import { createUnitelClient, type UnitelClient } from '../../src/channels/sms/unitel-client.js';
import { unitelSmsHandler } from '../../src/channels/sms/unitel-handler.js';
import { parseUnitelConfig } from '../../src/config/unitel.js';
import { createPool } from '../../src/db/pool.js';
import {
  NO_DELIVERY_REPORT,
  deliveryConfirmation,
  type DeliveryConfirmation,
} from '../../src/modules/deliveries/confirmation.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import {
  DeliveryRetryError,
  deliveryProcessor,
  type DeliveryProcessor,
} from '../../src/modules/deliveries/processor.js';
import { pgDeliveryRepository } from '../../src/modules/deliveries/repository.js';
import { deliveryStateMachine } from '../../src/modules/deliveries/state-machine.js';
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
import { createSimApp } from '../../tools/unitel-sim/app.js';
import { DEFAULT_BEHAVIOUR, type Behaviour } from '../../tools/unitel-sim/behaviour.js';
import { BASE_PATH } from '../../tools/unitel-sim/contract.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const TEXT = 'A sua licença foi renovada.';
const MAX_ATTEMPTS = 5;
const WINDOW_MS = 60 * 60_000;
/** Client timeouts, short for the tests; the simulator holds requests longer. */
const TIMEOUT_MS = 600;
const SIM_HOLD_MS = 3_000;

const logs = captureLogs();
let sim: Server;
let simUrl: string;
let client: UnitelClient;
let database: TestDatabase;
let pool: pg.Pool;
let apiQueue: QueueRuntime;
let submitService: ReturnType<typeof notificationService>;
let principal: SystemPrincipal;
let processor: DeliveryProcessor;
let confirmation: DeliveryConfirmation;

async function behave(patch: Partial<Behaviour>): Promise<void> {
  await fetch(`${simUrl}/admin/behaviour`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

beforeAll(async () => {
  const app = createSimApp({ behaviour: DEFAULT_BEHAVIOUR, log: () => undefined });
  await new Promise<void>((resolve) => {
    sim = app.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  simUrl = `http://127.0.0.1:${String((sim.address() as AddressInfo).port)}`;
  const config = parseUnitelConfig({
    UNITEL_BASE_URL: `${simUrl}${BASE_PATH}`,
    UNITEL_USER_ID: 'avisa',
    UNITEL_USER_NAME: 'avisa-app',
    UNITEL_CANAL_CODE: 'SMSGW',
    UNITEL_ROLES_NAME: 'SMSGW',
    UNITEL_PASSWORD: 'sim-shared-password',
    UNITEL_REMOTE_IP: '10.0.0.5',
    UNITEL_SENDERS: 'GOV.ST',
    UNITEL_SENDER_GOV_ST_CLIENT_ID: 'client-gov',
    UNITEL_SENDER_GOV_ST_TOKEN: 'sim-token-gov',
    UNITEL_CONNECT_TIMEOUT_MS: '200',
    UNITEL_TIMEOUT_MS: String(TIMEOUT_MS),
  });
  if (config === null) throw new Error('no Unitel config');
  client = createUnitelClient(config);

  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  const appUrl = database.roles.appUrl;
  const { logger } = logs;

  pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test-confirm', logger });
  apiQueue = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: 'avisa-test-confirm-q',
    logger,
  });
  apiQueue.start();
  await apiQueue.started();

  await pool.query(
    `INSERT INTO institutions (id, name, status, synced_at) VALUES ('inst-transportes', 'Transportes', 'active', now())`,
  );
  const system = await pool.query<{ id: string }>(
    `INSERT INTO systems (name, display_name, institution_id, webhook_url)
     VALUES ('licencas', 'Licenças', 'inst-transportes', 'https://licencas.gov.st/avisa')
     RETURNING id`,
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
    systemName: 'licencas',
    institutionId: 'inst-transportes',
    apiKeyPrefix: 'avisa_test0000',
  };

  const metrics = deliveryMetrics();
  submitService = notificationService({
    pool,
    notifications: pgNotificationRepository(pool),
    senders: pgSenderLookup(pool),
    templates: pgTemplateLookup(pool),
    templateService: templateService(),
    suppressions: pgSuppressionLookup(pool),
    stateMachine: deliveryStateMachine({
      pool,
      events: deliveryEventBus(logger),
      metrics: deliveryMetrics(),
      logger,
    }),
    queue: pgBossDeliveryQueue(apiQueue),
    logger,
    contentRetentionDays: 90,
    metrics,
  });
  const stateMachine = deliveryStateMachine({
    pool,
    events: deliveryEventBus(logger),
    metrics,
    logger,
    inTransaction: [webhookRecorder(pgWebhookRepository(), pgBossWebhookQueue(apiQueue))],
  });
  processor = deliveryProcessor({
    pool,
    repository: pgDeliveryRepository(),
    stateMachine,
    handlers: { sms: unitelSmsHandler({ config, client, logger }) },
    metrics,
    logger,
    maxAttempts: { sms: MAX_ATTEMPTS, email: MAX_ATTEMPTS, inapp: MAX_ATTEMPTS },
    confirmationWindowMs: { sms: WINDOW_MS },
  });
  confirmation = deliveryConfirmation({ pool, stateMachine, logger });
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  client.close();
  sim.closeAllConnections();
  await new Promise((resolve) => sim.close(resolve));
  await apiQueue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  await fetch(`${simUrl}/admin/reset`, { method: 'POST' });
});

async function submitSms(phone: string) {
  const { notification } = await submitService.submit(principal, randomUUID(), {
    channels: ['sms'],
    recipient: { phone },
    text: { sms: TEXT },
  });
  const { rows } = await pool.query<{ id: string; provider_serial: string }>(
    `SELECT id, provider_serial::text AS provider_serial FROM deliveries WHERE notification_id = $1`,
    [notification.id],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('no delivery');
  return {
    notificationId: notification.id,
    deliveryId: row.id,
    serialNo: `1${row.provider_serial.padStart(12, '0')}`,
  };
}

/** One pg-boss run of the job; 'retry' when the processor asks for another run. */
async function run(notificationId: string, deliveryId: string, retryCount: number) {
  try {
    return await processor.process({
      id: deliveryId,
      data: { deliveryId, notificationId, channel: 'sms' },
      retryCount,
      retryLimit: MAX_ATTEMPTS + 2,
      signal: new AbortController().signal,
    });
  } catch (error) {
    if (error instanceof DeliveryRetryError) return 'retry';
    throw error;
  }
}

/** An SMS the simulator accepted: sent, waiting for its report. */
async function sentSms(phone: string) {
  const sms = await submitSms(phone);
  expect(await run(sms.notificationId, sms.deliveryId, 0)).toBe('sent');
  return sms;
}

async function deliveryRow(deliveryId: string) {
  const { rows } = await pool.query<{
    status: string;
    last_error: string | null;
    waits_until: Date | null;
  }>(`SELECT status, last_error, next_attempt_at AS waits_until FROM deliveries WHERE id = $1`, [
    deliveryId,
  ]);
  return rows[0];
}

interface EventRow {
  kind: 'status_change' | 'unconfirmed';
  from: string;
  to: string;
  providerStatus: string | null;
  detail: string | null;
  applied: boolean;
  webhook: boolean;
}

/** Its events after the first (queued), oldest first, with whether a webhook reports each. */
async function eventsAfterQueued(deliveryId: string): Promise<EventRow[]> {
  const { rows } = await pool.query<EventRow>(
    `SELECT e.kind, e.from_status AS "from", e.to_status AS "to", e.provider_status AS "providerStatus",
            e.detail, e.applied, w.id IS NOT NULL AS webhook
       FROM delivery_events e LEFT JOIN webhook_dispatches w ON w.delivery_event_id = e.id
      WHERE e.delivery_id = $1 AND e.from_status IS NOT NULL
      ORDER BY e.id`,
    [deliveryId],
  );
  return rows;
}

describe('waiting for confirmation', () => {
  it('an accepted SMS is sent and waits until the end of its window', async () => {
    const before = Date.now();
    const { deliveryId } = await sentSms('+2399910001');

    const row = await deliveryRow(deliveryId);
    expect(row?.status).toBe('sent');
    expect(row?.waits_until?.getTime()).toBeGreaterThanOrEqual(before + WINDOW_MS - 1_000);
    expect(row?.waits_until?.getTime()).toBeLessThanOrEqual(Date.now() + WINDOW_MS + 1_000);
  });

  it('70001 "queued for later delivery" is sent, never failed, with the code on its event', async () => {
    await behave({ sendMode: 'later' });
    const { deliveryId } = await sentSms('+2399910002');

    expect(await deliveryRow(deliveryId)).toMatchObject({ status: 'sent', last_error: null });
    expect(await eventsAfterQueued(deliveryId)).toEqual([
      expect.objectContaining({
        from: 'queued',
        to: 'sent',
        providerStatus: '70001',
        applied: true,
      }),
    ]);
  });
});

describe('a delivery report settles it', () => {
  it('delivered: sent -> delivered, code stored, webhook recorded, window cleared', async () => {
    const { deliveryId, serialNo } = await sentSms('+2399920001');

    const result = await confirmation.settle({
      channel: 'sms',
      providerRef: serialNo,
      to: 'delivered',
      providerStatus: 'DELIVRD',
      occurredAt: new Date('2026-12-16T10:00:00Z'),
    });

    expect(result).toEqual({ kind: 'applied', deliveryId, from: 'sent' });
    expect(await deliveryRow(deliveryId)).toEqual({
      status: 'delivered',
      last_error: null,
      waits_until: null,
    });
    expect(await eventsAfterQueued(deliveryId)).toEqual([
      expect.objectContaining({ to: 'sent', webhook: true }),
      {
        kind: 'status_change',
        from: 'sent',
        to: 'delivered',
        providerStatus: 'DELIVRD',
        detail: null,
        applied: true,
        webhook: true,
      },
    ]);
    const { rows } = await pool.query<{ delivered_at: Date }>(
      'SELECT delivered_at FROM deliveries WHERE id = $1',
      [deliveryId],
    );
    expect(rows[0]?.delivered_at.toISOString()).toBe('2026-12-16T10:00:00.000Z');
  });

  it('failed: sent -> failed with its error code, webhook recorded', async () => {
    await behave({ sendMode: 'later' });
    const { deliveryId, serialNo } = await sentSms('+2399920002');

    const result = await confirmation.settle({
      channel: 'sms',
      providerRef: serialNo,
      to: 'failed',
      providerStatus: 'EXPIRED',
      errorCode: 'UNITEL_DLR_EXPIRED',
    });

    expect(result).toMatchObject({ kind: 'applied', from: 'sent' });
    expect(await deliveryRow(deliveryId)).toEqual({
      status: 'failed',
      last_error: 'UNITEL_DLR_EXPIRED',
      waits_until: null,
    });
    expect((await eventsAfterQueued(deliveryId)).at(-1)).toEqual({
      kind: 'status_change',
      from: 'sent',
      to: 'failed',
      providerStatus: 'EXPIRED',
      detail: 'UNITEL_DLR_EXPIRED',
      applied: true,
      webhook: true,
    });
  });

  it('a failure report without an error code is stored as PROVIDER_REPORTED_FAILURE', async () => {
    const { deliveryId, serialNo } = await sentSms('+2399920003');

    await confirmation.settle({
      channel: 'sms',
      providerRef: serialNo,
      to: 'failed',
      providerStatus: 'UNDELIV',
    });

    expect(await deliveryRow(deliveryId)).toMatchObject({
      status: 'failed',
      last_error: 'PROVIDER_REPORTED_FAILURE',
    });
  });

  it('settles one left queued with AWAITING_DELIVERY_REPORT: queued -> delivered', async () => {
    await behave({ sendMode: 'timeout', timeoutMs: SIM_HOLD_MS, acceptOnTimeout: true });
    const { notificationId, deliveryId, serialNo } = await submitSms('+2399920004');
    expect(await run(notificationId, deliveryId, 0)).toBe('retry');
    expect(await run(notificationId, deliveryId, 1)).toBe('retry');
    expect(await run(notificationId, deliveryId, 2)).toBe('unconfirmed');
    const waiting = await deliveryRow(deliveryId);
    expect(waiting).toMatchObject({ status: 'queued', last_error: 'AWAITING_DELIVERY_REPORT' });
    expect(waiting?.waits_until).not.toBeNull();

    const result = await confirmation.settle({
      channel: 'sms',
      providerRef: serialNo,
      to: 'delivered',
      providerStatus: 'DELIVRD',
    });

    expect(result).toEqual({ kind: 'applied', deliveryId, from: 'queued' });
    expect(await deliveryRow(deliveryId)).toEqual({
      status: 'delivered',
      last_error: null,
      waits_until: null,
    });
  });
});

describe('repeated, late and unknown reports', () => {
  it('a duplicate report is a no-op: one event, one webhook', async () => {
    const { deliveryId, serialNo } = await sentSms('+2399930001');
    const report = {
      channel: 'sms' as const,
      providerRef: serialNo,
      to: 'delivered' as const,
      providerStatus: 'DELIVRD',
    };

    expect((await confirmation.settle(report)).kind).toBe('applied');
    expect(await confirmation.settle(report)).toEqual({ kind: 'duplicate', deliveryId });

    const events = await eventsAfterQueued(deliveryId);
    expect(events.map((e) => e.to)).toEqual(['sent', 'delivered']);
  });

  it('a late report that would move it backwards is stored, not applied, no webhook', async () => {
    const { deliveryId, serialNo } = await sentSms('+2399930002');
    await confirmation.settle({
      channel: 'sms',
      providerRef: serialNo,
      to: 'delivered',
      providerStatus: 'DELIVRD',
    });

    const result = await confirmation.settle({
      channel: 'sms',
      providerRef: serialNo,
      to: 'failed',
      providerStatus: 'UNDELIV',
      errorCode: 'UNITEL_DLR_UNDELIVERABLE',
    });

    expect(result).toEqual({ kind: 'ignored', deliveryId, status: 'delivered' });
    expect(await deliveryRow(deliveryId)).toMatchObject({ status: 'delivered', last_error: null });
    expect((await eventsAfterQueued(deliveryId)).at(-1)).toMatchObject({
      from: 'delivered',
      to: 'failed',
      applied: false,
      webhook: false,
    });
  });

  it('a report for an unknown reference changes nothing and is logged', async () => {
    const before = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM delivery_events',
    );

    const result = await confirmation.settle({
      channel: 'sms',
      providerRef: '1999999999999',
      to: 'delivered',
      providerStatus: 'DELIVRD',
    });

    expect(result).toEqual({ kind: 'unknown-reference' });
    const after = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM delivery_events');
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
    expect(
      logs.lines().find((line) => line.message === 'delivery report for an unknown reference'),
    ).toMatchObject({ level: 'warn', providerRef: 1999999999999 });
  });

  it('a reference of another channel is unknown', async () => {
    const { serialNo } = await sentSms('+2399930003');

    expect(
      await confirmation.settle({
        channel: 'email',
        providerRef: serialNo,
        to: 'delivered',
        providerStatus: '250',
      }),
    ).toEqual({ kind: 'unknown-reference' });
  });
});

describe('no confirmation within the window', () => {
  /** As if the window ended: its end moved into the past. */
  async function windowEnds(deliveryId: string): Promise<void> {
    await pool.query(
      `UPDATE deliveries SET next_attempt_at = now() - interval '1 second' WHERE id = $1`,
      [deliveryId],
    );
  }

  it('records one unconfirmed event, keeps the status sent, and fires no webhook', async () => {
    const { deliveryId } = await sentSms('+2399940001');
    const notDue = await sentSms('+2399940002');
    await windowEnds(deliveryId);

    expect(await confirmation.sweepUnconfirmed()).toBe(1);

    expect(await deliveryRow(deliveryId)).toEqual({
      status: 'sent',
      last_error: null,
      waits_until: null,
    });
    expect((await eventsAfterQueued(deliveryId)).at(-1)).toEqual({
      kind: 'unconfirmed',
      from: 'sent',
      to: 'sent',
      providerStatus: null,
      detail: NO_DELIVERY_REPORT,
      applied: false,
      webhook: false,
    });
    // Still within its window: untouched.
    expect((await deliveryRow(notDue.deliveryId))?.waits_until).not.toBeNull();
    expect(await eventsAfterQueued(notDue.deliveryId)).toHaveLength(1);

    // Recorded once: the next sweep finds nothing.
    expect(await confirmation.sweepUnconfirmed()).toBe(0);
    expect(await eventsAfterQueued(deliveryId)).toHaveLength(2);
  });

  it('a report after the window still settles it', async () => {
    const { deliveryId, serialNo } = await sentSms('+2399940003');
    await windowEnds(deliveryId);
    await confirmation.sweepUnconfirmed();

    expect(
      await confirmation.settle({
        channel: 'sms',
        providerRef: serialNo,
        to: 'delivered',
        providerStatus: 'DELIVRD',
      }),
    ).toEqual({ kind: 'applied', deliveryId, from: 'sent' });
    expect((await eventsAfterQueued(deliveryId)).map((e) => [e.kind, e.to])).toEqual([
      ['status_change', 'sent'],
      ['unconfirmed', 'sent'],
      ['status_change', 'delivered'],
    ]);
  });

  it('one left queued with AWAITING_DELIVERY_REPORT stays queued, unconfirmed', async () => {
    await behave({ sendMode: 'timeout', timeoutMs: SIM_HOLD_MS, acceptOnTimeout: true });
    const { notificationId, deliveryId } = await submitSms('+2399940004');
    await run(notificationId, deliveryId, 0);
    await run(notificationId, deliveryId, 1);
    expect(await run(notificationId, deliveryId, 2)).toBe('unconfirmed');
    await windowEnds(deliveryId);

    expect(await confirmation.sweepUnconfirmed()).toBe(1);

    expect(await deliveryRow(deliveryId)).toEqual({
      status: 'queued',
      last_error: 'AWAITING_DELIVERY_REPORT',
      waits_until: null,
    });
    expect((await eventsAfterQueued(deliveryId)).at(-1)).toMatchObject({
      kind: 'unconfirmed',
      from: 'queued',
      to: 'queued',
      applied: false,
    });
  });

  it('works through large backlogs in batches', async () => {
    const ids: string[] = [];
    for (const phone of ['+2399940005', '+2399940006', '+2399940007']) {
      const { deliveryId } = await sentSms(phone);
      await windowEnds(deliveryId);
      ids.push(deliveryId);
    }

    expect(await confirmation.sweepUnconfirmed({ batchSize: 2 })).toBe(3);
    for (const id of ids) {
      expect((await eventsAfterQueued(id)).at(-1)).toMatchObject({ kind: 'unconfirmed' });
    }
  });
});

describe('the database refuses an inconsistent event', () => {
  it('an unconfirmed event must keep the status and not be applied', async () => {
    const { deliveryId } = await sentSms('+2399950001');

    await expect(
      pool.query(
        `INSERT INTO delivery_events (delivery_id, from_status, to_status, kind, applied)
         VALUES ($1, 'sent', 'delivered', 'unconfirmed', false)`,
        [deliveryId],
      ),
    ).rejects.toMatchObject({ constraint: 'delivery_events_unconfirmed_keeps_status' });
    await expect(
      pool.query(
        `INSERT INTO delivery_events (delivery_id, from_status, to_status, kind, applied)
         VALUES ($1, 'sent', 'sent', 'unconfirmed', true)`,
        [deliveryId],
      ),
    ).rejects.toMatchObject({ constraint: 'delivery_events_unconfirmed_keeps_status' });
  });
});
