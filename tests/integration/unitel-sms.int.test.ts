/**
 * The Unitel SMS handler (T2.1) against the Unitel simulator (tools/unitel-sim), over
 * real HTTP: the real client, the real mapping, and the simulator's copy of Unitel's
 * contract.
 *
 * - The handler alone: accepted, each permanent refusal, throttling and 5xx, and the two
 *   kinds of timeout (before the request left, and after it was sent).
 * - The worker end to end (real PostgreSQL): a timeout after the request was sent is
 *   resent once with the same SerialNo, then left waiting for a delivery report, never
 *   sent a third time.
 */
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo, LookupFunction } from 'node:net';
import pg from 'pg';
import type { DeliveryToSend, HandlerResult } from '../../src/channels/handler.js';
import { createUnitelClient, type UnitelClient } from '../../src/channels/sms/unitel-client.js';
import { unitelSmsHandler } from '../../src/channels/sms/unitel-handler.js';
import { parseUnitelConfig, type UnitelConfig } from '../../src/config/unitel.js';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import { createPool } from '../../src/db/pool.js';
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
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { pgBossDeliveryQueue } from '../../src/queue/delivery-queue.js';
import { createSimApp, type StoredMessage } from '../../tools/unitel-sim/app.js';
import { DEFAULT_BEHAVIOUR, type Behaviour } from '../../tools/unitel-sim/behaviour.js';
import { BASE_PATH } from '../../tools/unitel-sim/contract.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const TEXT = 'O seu pagamento de 1500 dobras foi recebido.';
const PASSWORD = 'sim-shared-password';
const TOKENS = { 'GOV.ST': 'sim-token-gov', IMPOSTOS: 'sim-token-impostos' };
const CLIENT_IDS = { 'GOV.ST': 'client-gov', IMPOSTOS: 'client-impostos' };
/** Client timeouts, short for the tests; the simulator holds requests longer. */
const CONNECT_TIMEOUT_MS = 200;
const TIMEOUT_MS = 600;
const SIM_HOLD_MS = 3_000;

const logs = captureLogs();
let sim: Server;
let simUrl: string;
let config: UnitelConfig;
let client: UnitelClient;
const silentLog = (): void => undefined;

function unitelEnv(baseUrl: string): Record<string, string> {
  return {
    UNITEL_BASE_URL: baseUrl,
    UNITEL_USER_ID: 'avisa',
    UNITEL_USER_NAME: 'avisa-app',
    UNITEL_CANAL_CODE: 'SMSGW',
    UNITEL_ROLES_NAME: 'SMSGW',
    UNITEL_PASSWORD: PASSWORD,
    UNITEL_REMOTE_IP: '10.0.0.5',
    UNITEL_SENDERS: 'GOV.ST,IMPOSTOS',
    UNITEL_SENDER_GOV_ST_CLIENT_ID: CLIENT_IDS['GOV.ST'],
    UNITEL_SENDER_GOV_ST_TOKEN: TOKENS['GOV.ST'],
    UNITEL_SENDER_IMPOSTOS_CLIENT_ID: CLIENT_IDS.IMPOSTOS,
    UNITEL_SENDER_IMPOSTOS_TOKEN: TOKENS.IMPOSTOS,
    UNITEL_CONNECT_TIMEOUT_MS: String(CONNECT_TIMEOUT_MS),
    UNITEL_TIMEOUT_MS: String(TIMEOUT_MS),
  };
}

function configFor(baseUrl: string): UnitelConfig {
  const parsed = parseUnitelConfig(unitelEnv(baseUrl));
  if (parsed === null) throw new Error('no Unitel config');
  return parsed;
}

async function simCall(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${simUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return res.json();
}

async function behave(patch: Partial<Behaviour>): Promise<void> {
  await simCall('PATCH', '/admin/behaviour', patch);
}

async function simMessages(): Promise<StoredMessage[]> {
  return (await simCall('GET', '/admin/messages')) as StoredMessage[];
}

beforeAll(async () => {
  const app = createSimApp({ behaviour: DEFAULT_BEHAVIOUR, log: silentLog });
  await new Promise<void>((resolve) => {
    sim = app.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  simUrl = `http://127.0.0.1:${String((sim.address() as AddressInfo).port)}`;
  config = configFor(`${simUrl}${BASE_PATH}`);
  client = createUnitelClient(config);
});

afterAll(async () => {
  client.close();
  sim.closeAllConnections();
  await new Promise((resolve) => sim.close(resolve));
});

beforeEach(async () => {
  await simCall('POST', '/admin/reset');
});

// --- the handler alone ----------------------------------------------------------------

let nextSerial = 1;

function delivery(overrides: Partial<DeliveryToSend> = {}): DeliveryToSend {
  nextSerial += 1;
  return {
    deliveryId: randomUUID(),
    notificationId: randomUUID(),
    channel: 'sms',
    systemId: randomUUID(),
    systemDisplayName: 'GovPay',
    systemEmailReplyTo: null,
    systemEmailLogoUrl: null,
    attempts: 0,
    providerReference: null,
    providerSerial: String(nextSerial),
    ambiguousAttempts: 0,
    highPriority: false,
    confidential: false,
    recipient: { phone: '+2399912345', email: null, userId: null },
    smsSenderId: randomUUID(),
    smsSenderName: 'GOV.ST',
    emailSenderId: null,
    emailSender: null,
    content: {
      smsText: TEXT,
      emailSubject: null,
      emailText: null,
      emailHtml: null,
      inappTitle: null,
      inappBody: null,
      inappLink: null,
    },
    ...overrides,
  };
}

const handler = () => unitelSmsHandler({ config, client, logger: logs.logger });
const send = (d: DeliveryToSend, signal = new AbortController().signal): Promise<HandlerResult> =>
  handler().send(d, { signal });
const serialOf = (d: DeliveryToSend): string => `1${d.providerSerial.padStart(12, '0')}`;

describe('Unitel handler: accepted', () => {
  it('is sent, with the SerialNo as reference, through the account of the Sender ID', async () => {
    await behave({
      accounts: { [CLIENT_IDS['GOV.ST']]: TOKENS['GOV.ST'] },
      allowedIps: ['10.0.0.5'],
    });
    const d = delivery();

    expect(await send(d)).toEqual({
      outcome: 'sent',
      providerRef: serialOf(d),
      providerStatus: '1',
      parts: 1,
    });
    expect(await simMessages()).toEqual([
      expect.objectContaining({
        serialNo: serialOf(d),
        clientId: 'client-gov',
        msisdn: '23***45',
        length: TEXT.length,
      }),
    ]);
  });

  it('uses the IMPOSTOS account for the IMPOSTOS Sender ID', async () => {
    await behave({ accounts: { [CLIENT_IDS.IMPOSTOS]: TOKENS.IMPOSTOS } });
    const d = delivery({ smsSenderName: 'IMPOSTOS' });

    expect((await send(d)).outcome).toBe('sent');
    expect((await simMessages()).map((m) => m.clientId)).toEqual(['client-impostos']);
  });

  it('counts the parts of a long message', async () => {
    const d = delivery({ content: { ...delivery().content, smsText: 'a'.repeat(161) } });
    expect(await send(d)).toMatchObject({ outcome: 'sent', parts: 2 });
  });

  it('sends GSM-7 text and counts its parts, whatever text was stored', async () => {
    // As UCS-2 this would be 102 code units, 2 parts; in GSM-7 it is 104 characters, 1 part.
    const stored = `${'ã'.repeat(100)} €`;
    const d = delivery({ content: { ...delivery().content, smsText: stored } });

    expect(await send(d)).toMatchObject({ outcome: 'sent', parts: 1 });
    expect((await simMessages()).map((m) => m.length)).toEqual([`${'a'.repeat(100)} EUR`.length]);
  });
});

describe('Unitel handler: permanent refusals fail at once', () => {
  it.each<[string, Partial<Behaviour>, string]>([
    [
      '-2: token does not match the ClientID',
      { accounts: { 'client-gov': 'another-token' } },
      'UNITEL_-2',
    ],
    ['-100: calling IP rejected', { allowedIps: ['10.9.9.9'] }, 'UNITEL_-100'],
    ['an undocumented ResponseCode', { sendMode: 'code', responseCode: -999 }, 'UNITEL_-999'],
    ['HTTP 400', { sendMode: 'error', errorStatus: 400 }, 'UNITEL_HTTP_400'],
    ['HTTP 401', { sendMode: 'error', errorStatus: 401 }, 'UNITEL_HTTP_401'],
    ['HTTP 403', { sendMode: 'error', errorStatus: 403 }, 'UNITEL_HTTP_403'],
    ['another 4xx (422)', { sendMode: 'error', errorStatus: 422 }, 'UNITEL_HTTP_422'],
  ])('%s', async (_name, behaviour, errorCode) => {
    await behave(behaviour);

    const result = await send(delivery());

    expect(result).toMatchObject({ outcome: 'failed', errorCode });
    expect(result.providerRef).toBeUndefined();
    expect(await simMessages()).toEqual([]);
  });

  it('fails without calling Unitel when the Sender ID has no account', async () => {
    expect(await send(delivery({ smsSenderName: 'AVISA' }))).toEqual({
      outcome: 'failed',
      errorCode: 'UNITEL_NO_ACCOUNT',
    });
  });

  it('raises an alert for a configuration fault', async () => {
    await behave({ allowedIps: ['10.9.9.9'] });
    const d = delivery();
    await send(d);

    const alert = logs.lines().find((line) => line.deliveryId === d.deliveryId);
    expect(alert).toMatchObject({
      level: 'error',
      alert: 'unitel-config',
      errorCode: 'UNITEL_-100',
    });
  });
});

describe('Unitel handler: throttling and server errors are retried', () => {
  it.each<[string, number, string, boolean]>([
    ['throttled (429)', 429, 'UNITEL_HTTP_429', false],
    ['500', 500, 'UNITEL_HTTP_500', false],
    ['502', 502, 'UNITEL_HTTP_502', false],
    ['503', 503, 'UNITEL_HTTP_503', false],
    ['404 (wrong base URL or redeploy)', 404, 'UNITEL_HTTP_404', false],
    [
      '504: the gateway gave up on the backend, which may have sent it',
      504,
      'UNITEL_HTTP_504',
      true,
    ],
  ])('%s', async (_name, errorStatus, errorCode, ambiguous) => {
    await behave({ sendMode: 'error', errorStatus });

    const result = await send(delivery());

    expect(result).toMatchObject({ outcome: 'retry', errorCode });
    expect(result.ambiguous === true).toBe(ambiguous);
    expect(result.providerRef).toBeUndefined();
  });
});

describe('Unitel handler: timeouts', () => {
  it('before the request was sent (connection never made): a plain retry', async () => {
    // A host name (an IP address skips the lookup) that never resolves: never connects.
    const neverResolves: LookupFunction = () => undefined;
    const stuck = createUnitelClient({
      ...configFor(`http://unitel.test:4010${BASE_PATH}`),
      lookup: neverResolves,
    });
    try {
      const started = Date.now();
      const result = await unitelSmsHandler({ config, client: stuck, logger: logs.logger }).send(
        delivery(),
        { signal: new AbortController().signal },
      );

      expect(result).toMatchObject({ outcome: 'retry', errorCode: 'UNITEL_CONNECT_TIMEOUT' });
      expect(result.ambiguous).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(TIMEOUT_MS);
    } finally {
      stuck.close();
    }
    expect(await simMessages()).toEqual([]);
  });

  it('before the request was sent (connection refused): a plain retry', async () => {
    const closedPort = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => {
          resolve(port);
        });
      });
    });
    const refused = createUnitelClient(
      configFor(`http://127.0.0.1:${String(closedPort)}${BASE_PATH}`),
    );
    try {
      const result = await unitelSmsHandler({ config, client: refused, logger: logs.logger }).send(
        delivery(),
        { signal: new AbortController().signal },
      );
      expect(result).toMatchObject({ outcome: 'retry', errorCode: 'UNITEL_UNREACHABLE' });
      expect(result.ambiguous).toBeUndefined();
    } finally {
      refused.close();
    }
  });

  it('after the request was sent: ambiguous, resent once with the same SerialNo, then no more', async () => {
    await behave({ sendMode: 'timeout', timeoutMs: SIM_HOLD_MS, acceptOnTimeout: true });
    const d = delivery();

    const first = await send(d);
    expect(first).toEqual({
      outcome: 'retry',
      errorCode: 'UNITEL_TIMEOUT',
      providerStatus: 'timeout',
      ambiguous: true,
    });

    // The worker counted it: this is the one resend.
    const second = await send({ ...d, attempts: 1, ambiguousAttempts: 1 });
    expect(second).toEqual({
      outcome: 'retry',
      errorCode: 'UNITEL_TIMEOUT',
      providerStatus: 'timeout',
      ambiguous: true,
      providerRef: serialOf(d),
    });

    expect((await simMessages()).map((m) => m.serialNo)).toEqual([serialOf(d), serialOf(d)]);
  });

  it('after the request was sent, then accepted on the resend: sent', async () => {
    await behave({ sendMode: 'timeout', timeoutMs: SIM_HOLD_MS, acceptOnTimeout: false });
    const d = delivery();
    expect((await send(d)).ambiguous).toBe(true);

    await behave({ sendMode: 'ok' });
    expect(await send({ ...d, attempts: 1, ambiguousAttempts: 1 })).toMatchObject({
      outcome: 'sent',
      providerRef: serialOf(d),
    });
  });

  it('a 503 on the resend after an ambiguous attempt sends no more either', async () => {
    await behave({ sendMode: 'error', errorStatus: 503 });
    const d = delivery({ attempts: 1, ambiguousAttempts: 1 });

    expect(await send(d)).toMatchObject({
      outcome: 'retry',
      errorCode: 'UNITEL_HTTP_503',
      providerRef: serialOf(d),
      ambiguous: false,
    });
  });

  it('stops when the worker gives up on the job (aborted after sending)', async () => {
    await behave({ sendMode: 'timeout', timeoutMs: SIM_HOLD_MS });
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 100);

    expect(await send(delivery(), controller.signal)).toMatchObject({
      outcome: 'retry',
      errorCode: 'UNITEL_ABORTED',
      ambiguous: true,
    });
  });
});

describe('Unitel handler: logs', () => {
  it('never logs the password, a token, the text or the full number', () => {
    const text = logs.text();
    expect(text).not.toContain(PASSWORD);
    for (const token of Object.values(TOKENS)) expect(text).not.toContain(token);
    expect(text).not.toContain(TEXT);
    expect(text).not.toContain('2399912345');
    expect(text).not.toContain('9912345');
  });
});

// --- the worker end to end ------------------------------------------------------------

describe('Unitel through the delivery worker (real PostgreSQL)', () => {
  const MAX_ATTEMPTS = 5;
  let database: TestDatabase;
  let pool: pg.Pool;
  let apiQueue: QueueRuntime;
  let submitService: ReturnType<typeof notificationService>;
  let principal: SystemPrincipal;
  let processor: DeliveryProcessor;

  beforeAll(async () => {
    database = await startTestDatabase({ avisaRoles: true });
    if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
    const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
    if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
    const appUrl = database.roles.appUrl;
    const { logger } = logs;

    pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test-unitel', logger });
    apiQueue = createQueueRuntime({
      databaseUrl: appUrl,
      applicationName: 'avisa-test-unitel-q',
      logger,
    });
    apiQueue.start();
    await apiQueue.started();

    await pool.query(
      `INSERT INTO institutions (id, name, status, synced_at) VALUES ('inst-financas', 'Finanças', 'active', now())`,
    );
    const system = await pool.query<{ id: string }>(
      `INSERT INTO systems (name, display_name, institution_id) VALUES ('govpay', 'GovPay', 'inst-financas')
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
      systemName: 'govpay',
      institutionId: 'inst-financas',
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
    processor = deliveryProcessor({
      pool,
      repository: pgDeliveryRepository(),
      stateMachine: deliveryStateMachine({
        pool,
        events: deliveryEventBus(logger),
        metrics,
        logger,
      }),
      handlers: { sms: unitelSmsHandler({ config, client, logger }) },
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

  async function deliveryRow(deliveryId: string) {
    const { rows } = await pool.query<{
      status: string;
      attempts: number;
      ambiguous_attempts: number;
      last_error: string | null;
      provider_reference: string | null;
      sms_parts: number | null;
    }>(
      `SELECT status, attempts, ambiguous_attempts, last_error, provider_reference, sms_parts
         FROM deliveries WHERE id = $1`,
      [deliveryId],
    );
    return rows[0];
  }

  it('is sent with the SerialNo as its provider reference', async () => {
    const { notificationId, deliveryId, serialNo } = await submitSms('+2399911111');

    expect(await run(notificationId, deliveryId, 0)).toBe('sent');
    expect(await deliveryRow(deliveryId)).toEqual({
      status: 'sent',
      attempts: 1,
      ambiguous_attempts: 0,
      last_error: null,
      provider_reference: serialNo,
      sms_parts: 1,
    });
  });

  it('fails for good on a permanent refusal', async () => {
    await behave({ allowedIps: ['10.9.9.9'] });
    const { notificationId, deliveryId } = await submitSms('+2399922222');

    expect(await run(notificationId, deliveryId, 0)).toBe('failed');
    expect(await deliveryRow(deliveryId)).toMatchObject({
      status: 'failed',
      attempts: 1,
      last_error: 'UNITEL_-100',
    });
  });

  it('after a timeout once sent: resends once, then waits for a report, never a third send', async () => {
    await behave({ sendMode: 'timeout', timeoutMs: SIM_HOLD_MS, acceptOnTimeout: true });
    const { notificationId, deliveryId, serialNo } = await submitSms('+2399933333');

    // Run 1: sent, no answer. Ambiguous: counted, retried.
    expect(await run(notificationId, deliveryId, 0)).toBe('retry');
    expect(await deliveryRow(deliveryId)).toMatchObject({
      status: 'queued',
      attempts: 1,
      ambiguous_attempts: 1,
      last_error: 'UNITEL_TIMEOUT',
      provider_reference: null,
    });

    // Run 2: the one resend, same SerialNo, no answer again: keeps the reference.
    expect(await run(notificationId, deliveryId, 1)).toBe('retry');
    expect(await deliveryRow(deliveryId)).toMatchObject({
      status: 'queued',
      attempts: 2,
      ambiguous_attempts: 2,
      provider_reference: serialNo,
    });

    // Run 3: no poll on Unitel: it waits for a delivery report instead of sending.
    expect(await run(notificationId, deliveryId, 2)).toBe('unconfirmed');
    expect(await deliveryRow(deliveryId)).toMatchObject({
      status: 'queued',
      attempts: 2,
      last_error: 'AWAITING_DELIVERY_REPORT',
      provider_reference: serialNo,
    });

    expect((await simMessages()).filter((m) => m.serialNo === serialNo)).toHaveLength(2);
  });
});
