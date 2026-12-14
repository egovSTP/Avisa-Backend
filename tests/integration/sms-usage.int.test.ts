/**
 * SMS usage (sms_usage_daily) end to end: notifications accepted by the real service, the
 * real processor and state machine, a scripted fake SMS handler, against a real
 * PostgreSQL set up like production (everything at run time as avisa_app).
 *
 * An SMS is counted once, when its delivery leaves queued for sent, in that transaction:
 * per UTC day, system, institution and Sender ID, with the parts the handler reported.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { defaultFakeResult, fakeChannelHandlers } from '../../src/channels/fake.js';
import type { DeliveryToSend, HandlerResult } from '../../src/channels/handler.js';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import { createPool } from '../../src/db/pool.js';
import { withTransaction } from '../../src/db/transaction.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import {
  DeliveryRetryError,
  deliveryProcessor,
  type DeliveryProcessor,
  type RunOutcome,
} from '../../src/modules/deliveries/processor.js';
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
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { pgBossDeliveryQueue } from '../../src/queue/delivery-queue.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const MAX_ATTEMPTS = 3;
const SHORT = 'O seu pagamento foi recebido.';
/** 200 GSM-7 characters: 2 parts. */
const TWO_PARTS = 'a'.repeat(200);

const logs = captureLogs();
let database: TestDatabase;
let pool: pg.Pool;
let apiQueue: QueueRuntime;
let submitService: ReturnType<typeof notificationService>;
let stateMachine: DeliveryStateMachine;
let processor: DeliveryProcessor;

/** Outcomes scripted per delivery id; unscripted deliveries get the fake's default. */
const scripts = new Map<string, HandlerResult[]>();

const principals: Record<'govpay' | 'sigef' | 'sns', SystemPrincipal> = {
  govpay: principal(),
  sigef: principal(),
  sns: principal(),
};
const senderIds: Record<'GOV.ST' | 'IMPOSTOS', string> = { 'GOV.ST': '', IMPOSTOS: '' };

function principal(): SystemPrincipal {
  return { kind: 'system', systemId: '', systemName: '', institutionId: '', apiKeyPrefix: 'x' };
}

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  const appUrl = database.roles.appUrl;
  const { logger } = logs;

  pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test-usage', logger });
  apiQueue = createQueueRuntime({ databaseUrl: appUrl, applicationName: 'avisa-usage-q', logger });
  apiQueue.start();
  await apiQueue.started();

  await pool.query(
    `INSERT INTO institutions (id, name, status, synced_at)
     VALUES ('inst-financas', 'Finanças', 'active', now()), ('inst-saude', 'Saúde', 'active', now())`,
  );
  for (const name of ['GOV.ST', 'IMPOSTOS'] as const) {
    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO sms_senders (name) VALUES ($1) RETURNING id',
      [name],
    );
    senderIds[name] = rows[0]?.id ?? '';
  }
  // govpay (Finanças): GOV.ST by default, IMPOSTOS too. sigef (Finanças): IMPOSTOS.
  // sns (Saúde): GOV.ST.
  const systems = [
    ['govpay', 'inst-financas', ['GOV.ST', 'IMPOSTOS']],
    ['sigef', 'inst-financas', ['IMPOSTOS']],
    ['sns', 'inst-saude', ['GOV.ST']],
  ] as const;
  for (const [name, institutionId, senders] of systems) {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO systems (name, display_name, institution_id) VALUES ($1, $1, $2) RETURNING id`,
      [name, institutionId],
    );
    const systemId = rows[0]?.id ?? '';
    for (const sender of senders) {
      await pool.query(
        'INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)',
        [systemId, senderIds[sender]],
      );
    }
    await pool.query('UPDATE systems SET default_sms_sender_id = $1 WHERE id = $2', [
      senderIds[senders[0]],
      systemId,
    ]);
    principals[name] = { ...principals[name], systemId, systemName: name, institutionId };
  }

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
  stateMachine = deliveryStateMachine({ pool, events: deliveryEventBus(logger), metrics, logger });
  processor = deliveryProcessor({
    pool,
    repository: pgDeliveryRepository(),
    stateMachine,
    handlers: fakeChannelHandlers({
      decide: (delivery: DeliveryToSend) =>
        scripts.get(delivery.deliveryId)?.shift() ?? defaultFakeResult(delivery),
    }),
    metrics,
    logger,
    maxAttempts: { sms: MAX_ATTEMPTS, email: MAX_ATTEMPTS, inapp: MAX_ATTEMPTS },
  });
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await apiQueue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

// --- helpers -------------------------------------------------------------------------

let nextPhone = 9_800_000;

async function submit(
  system: keyof typeof principals,
  options: { text?: string; sender?: 'GOV.ST' | 'IMPOSTOS' } = {},
): Promise<{ notificationId: string; deliveryId: string }> {
  nextPhone += 1;
  const { notification } = await submitService.submit(principals[system], randomUUID(), {
    channels: ['sms'],
    recipient: { phone: `+239${String(nextPhone)}` },
    text: { sms: options.text ?? SHORT },
    ...(options.sender === undefined ? {} : { senders: { sms: options.sender } }),
  });
  const { rows } = await pool.query<{ id: string }>(
    'SELECT id FROM deliveries WHERE notification_id = $1',
    [notification.id],
  );
  const deliveryId = rows[0]?.id;
  if (deliveryId === undefined) throw new Error('no delivery');
  return { notificationId: notification.id, deliveryId };
}

/** One pg-boss run of the delivery's job; 'retry' when the processor asks for another. */
async function run(
  d: { notificationId: string; deliveryId: string },
  retryCount = 0,
): Promise<RunOutcome | 'retry'> {
  try {
    return await processor.process({
      id: d.deliveryId,
      data: { deliveryId: d.deliveryId, notificationId: d.notificationId, channel: 'sms' },
      retryCount,
      retryLimit: MAX_ATTEMPTS + 2,
      signal: new AbortController().signal,
    });
  } catch (error) {
    if (error instanceof DeliveryRetryError) return 'retry';
    throw error;
  }
}

interface UsageRow {
  day: string;
  system: string;
  institution: string;
  sender: string;
  messages: number;
  parts: number;
}

async function usage(): Promise<UsageRow[]> {
  const { rows } = await pool.query<UsageRow>(
    `SELECT to_char(u.day, 'YYYY-MM-DD') AS day, y.name AS system, u.institution_id AS institution,
            s.name AS sender, u.messages, u.parts
       FROM sms_usage_daily u
       JOIN systems y ON y.id = u.system_id
       JOIN sms_senders s ON s.id = u.sms_sender_id
      ORDER BY 1, 2, 4`,
  );
  return rows;
}

/** What changed in the counters since `before`: rows with their increments only. */
function added(before: UsageRow[], after: UsageRow[]): UsageRow[] {
  const key = (r: UsageRow) => `${r.day}|${r.system}|${r.institution}|${r.sender}`;
  const old = new Map(before.map((r) => [key(r), r]));
  return after
    .map((r) => ({
      ...r,
      messages: r.messages - (old.get(key(r))?.messages ?? 0),
      parts: r.parts - (old.get(key(r))?.parts ?? 0),
    }))
    .filter((r) => r.messages !== 0 || r.parts !== 0);
}

const today = (): string => new Date().toISOString().slice(0, 10);

// --- tests ---------------------------------------------------------------------------

describe('SMS usage counters', () => {
  it('counts each SMS once when sent, per system, institution and Sender ID', async () => {
    const before = await usage();

    const sent = [
      await submit('govpay'), // default: GOV.ST, 1 part
      await submit('govpay', { sender: 'IMPOSTOS', text: TWO_PARTS }),
      await submit('govpay', { sender: 'IMPOSTOS' }),
      await submit('sigef'), // default: IMPOSTOS
      await submit('sns', { text: TWO_PARTS }), // default: GOV.ST
    ];
    for (const d of sent) expect(await run(d)).toBe('sent');

    const day = today();
    expect(added(before, await usage())).toEqual([
      {
        day,
        system: 'govpay',
        institution: 'inst-financas',
        sender: 'GOV.ST',
        messages: 1,
        parts: 1,
      },
      {
        day,
        system: 'govpay',
        institution: 'inst-financas',
        sender: 'IMPOSTOS',
        messages: 2,
        parts: 3,
      },
      {
        day,
        system: 'sigef',
        institution: 'inst-financas',
        sender: 'IMPOSTOS',
        messages: 1,
        parts: 1,
      },
      { day, system: 'sns', institution: 'inst-saude', sender: 'GOV.ST', messages: 1, parts: 2 },
    ]);

    // Per institution, for billing: the sum over its systems and senders.
    const { rows } = await pool.query<{ institution_id: string; messages: number; parts: number }>(
      `SELECT institution_id, sum(messages)::int AS messages, sum(parts)::int AS parts
         FROM sms_usage_daily WHERE day = $1 GROUP BY institution_id ORDER BY 1`,
      [day],
    );
    const totals = Object.fromEntries(rows.map((r) => [r.institution_id, r]));
    expect(totals['inst-financas']).toMatchObject({ messages: 4, parts: 5 });
    expect(totals['inst-saude']).toMatchObject({ messages: 1, parts: 2 });
  });

  it("stores the handler's part count on the delivery and counts that", async () => {
    const d = await submit('sns'); // 1 part when accepted
    const accepted = await pool.query<{ sms_parts: number }>(
      'SELECT sms_parts FROM deliveries WHERE id = $1',
      [d.deliveryId],
    );
    expect(accepted.rows[0]?.sms_parts).toBe(1);
    scripts.set(d.deliveryId, [
      { outcome: 'sent', providerRef: `ref-${d.deliveryId}`, providerStatus: '1', parts: 2 },
    ]);
    const before = await usage();

    expect(await run(d)).toBe('sent');

    const sent = await pool.query<{ sms_parts: number }>(
      'SELECT sms_parts FROM deliveries WHERE id = $1',
      [d.deliveryId],
    );
    expect(sent.rows[0]?.sms_parts).toBe(2);
    expect(added(before, await usage())).toEqual([
      expect.objectContaining({ system: 'sns', sender: 'GOV.ST', messages: 1, parts: 2 }),
    ]);
  });

  it('counts nothing for a failed SMS or a retry, and once for a retry then sent', async () => {
    const failed = await submit('sigef');
    const retried = await submit('sigef');
    scripts.set(failed.deliveryId, [{ outcome: 'failed', errorCode: 'UNITEL_-2' }]);
    scripts.set(retried.deliveryId, [{ outcome: 'retry', errorCode: 'UNITEL_HTTP_503' }]);
    const before = await usage();

    expect(await run(failed)).toBe('failed');
    expect(await run(retried, 0)).toBe('retry');
    expect(added(before, await usage())).toEqual([]);

    expect(await run(retried, 1)).toBe('sent');
    expect(await run(retried, 2)).toBe('skipped'); // a repeated job changes nothing
    expect(added(before, await usage())).toEqual([
      expect.objectContaining({ system: 'sigef', sender: 'IMPOSTOS', messages: 1, parts: 1 }),
    ]);
  });

  it('does not count again when a sent SMS is delivered, or reported sent twice', async () => {
    const d = await submit('govpay');
    expect(await run(d)).toBe('sent');
    const before = await usage();

    await stateMachine.transition({ deliveryId: d.deliveryId, to: 'sent', parts: 1 });
    await stateMachine.transition({ deliveryId: d.deliveryId, to: 'delivered' });

    expect(added(before, await usage())).toEqual([]);
  });

  it('counts on the UTC day the provider accepted it', async () => {
    const d = await submit('sns');
    const before = await usage();

    // 23:30 on 31 December at UTC-1 is 00:30 on 1 January in UTC.
    await stateMachine.transition({
      deliveryId: d.deliveryId,
      to: 'sent',
      occurredAt: new Date('2026-12-31T23:30:00-01:00'),
      parts: 1,
    });

    expect(added(before, await usage())).toEqual([
      expect.objectContaining({ day: '2027-01-01', system: 'sns', messages: 1, parts: 1 }),
    ]);
  });

  it('rolls the count back with the transition', async () => {
    const d = await submit('sns');
    const before = await usage();

    await expect(
      withTransaction(pool, async (client) => {
        await stateMachine.transitionIn(client, { deliveryId: d.deliveryId, to: 'sent', parts: 1 });
        throw new Error('crash before the commit');
      }),
    ).rejects.toThrow('crash before the commit');

    expect(added(before, await usage())).toEqual([]);
    const { rows } = await pool.query<{ status: string }>(
      'SELECT status FROM deliveries WHERE id = $1',
      [d.deliveryId],
    );
    expect(rows[0]?.status).toBe('queued');
  });
});
