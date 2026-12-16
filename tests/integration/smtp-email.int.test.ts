/**
 * The SMTP e-mail handler (T3.1) against Mailpit, over real SMTP with STARTTLS:
 *
 * - what goes out: sender name and address, both parts, Message-ID, Avisa's headers;
 * - one pooled transport per login;
 * - forced refusals (Mailpit's chaos triggers): a 5xx, a 4xx, a refused login;
 * - a connection dropped in the middle of the message (a TCP proxy that cuts it);
 * - a server without STARTTLS, and a certificate not trusted: nothing is sent;
 * - the worker's /health/ready with the SMTP check;
 * - one delivery end to end through the processor and a real PostgreSQL.
 *
 * Mailpit is started with Testcontainers, with a self-signed certificate it makes itself
 * (MP_SMTP_TLS_CERT=sans:localhost), so the handler runs with tlsAllowUntrusted.
 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server as HttpServer } from 'node:http';
import { createServer, connect, type AddressInfo, type Server, type Socket } from 'node:net';
import pg from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { smtpCheck } from '../../src/channels/email/health.js';
import { smtpEmailHandler } from '../../src/channels/email/smtp-handler.js';
import { smtpTransports, type SmtpTransports } from '../../src/channels/email/transports.js';
import type { DeliveryToSend, HandlerResult } from '../../src/channels/handler.js';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import { credentialsFrom, type SmtpConfig } from '../../src/config/smtp.js';
import { createPool } from '../../src/db/pool.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import { deliveryProcessor } from '../../src/modules/deliveries/processor.js';
import { pgDeliveryRepository } from '../../src/modules/deliveries/repository.js';
import { deliveryStateMachine } from '../../src/modules/deliveries/state-machine.js';
import { workerHealthServer } from '../../src/modules/health/worker-server.js';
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

/** Keep in step with infra/docker-compose.yml. */
const MAILPIT_IMAGE = 'axllent/mailpit:v1.34.1';
const RECIPIENT = 'joana.silva@example.org';
const PASSWORDS = { SMTP: 'pw-default', SMTP_GOVPAY: 'pw-govpay' };

const logs = captureLogs();
let mailpit: StartedTestContainer;
let plainMailpit: StartedTestContainer;
let api: string;
let host: string;
let smtpPort: number;

// --- Mailpit --------------------------------------------------------------------------

function startMailpit(tls: boolean): Promise<StartedTestContainer> {
  return new GenericContainer(MAILPIT_IMAGE)
    .withEnvironment({
      MP_SMTP_AUTH_ACCEPT_ANY: 'true',
      MP_ENABLE_CHAOS: 'true',
      ...(tls
        ? {
            MP_SMTP_TLS_CERT: 'sans:localhost',
            MP_SMTP_TLS_KEY: 'sans:localhost',
            MP_SMTP_REQUIRE_STARTTLS: 'true',
            MP_SMTP_AUTH_ALLOW_INSECURE: 'false',
          }
        : { MP_SMTP_AUTH_ALLOW_INSECURE: 'true' }),
    })
    .withExposedPorts(1025, 8025)
    .withWaitStrategy(Wait.forHttp('/readyz', 8025))
    .start();
}

async function mailpitApi(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`Mailpit ${method} ${path}: HTTP ${String(res.status)}`);
  const text = await res.text();
  // Some calls (DELETE, PUT) answer a plain "ok".
  const json = res.headers.get('content-type')?.includes('json') === true;
  return json && text !== '' ? (JSON.parse(text) as unknown) : null;
}

interface Trigger {
  ErrorCode: number;
  Probability: number;
}
async function chaos(triggers: {
  Sender?: Trigger;
  Recipient?: Trigger;
  Authentication?: Trigger;
}) {
  const off = { ErrorCode: 451, Probability: 0 };
  await mailpitApi('PUT', '/api/v1/chaos', {
    Sender: off,
    Recipient: off,
    Authentication: { ErrorCode: 535, Probability: 0 },
    ...triggers,
  });
}

interface StoredMessage {
  ID: string;
  MessageID: string;
  From: { Name: string; Address: string };
  To: { Address: string }[];
  ReplyTo: { Address: string }[];
  Subject: string;
  Text: string;
  HTML: string;
}

async function storedMessages(): Promise<{ ID: string; MessageID: string }[]> {
  const list = (await mailpitApi('GET', '/api/v1/messages')) as {
    messages: { ID: string; MessageID: string }[];
  };
  return list.messages;
}

/** The stored message with this Message-ID (without brackets), waiting a little for it. */
async function storedMessage(messageId: string): Promise<StoredMessage> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const found = (await storedMessages()).find((m) => m.MessageID === messageId);
    if (found !== undefined) {
      return (await mailpitApi('GET', `/api/v1/message/${found.ID}`)) as StoredMessage;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Mailpit has no message ${messageId}`);
}

async function headersOf(message: StoredMessage): Promise<Record<string, string[]>> {
  return (await mailpitApi('GET', `/api/v1/message/${message.ID}/headers`)) as Record<
    string,
    string[]
  >;
}

// --- the handler ----------------------------------------------------------------------

const ENV = {
  SMTP_USER: 'noreply@avisa.gov.st',
  SMTP_PASSWORD: PASSWORDS.SMTP,
  SMTP_GOVPAY_USER: 'govpay@avisa.gov.st',
  SMTP_GOVPAY_PASSWORD: PASSWORDS.SMTP_GOVPAY,
};

function smtpConfig(overrides: Partial<SmtpConfig> = {}): SmtpConfig {
  return {
    host,
    port: smtpPort,
    defaultFrom: 'noreply@avisa.gov.st',
    messageIdDomain: 'avisa.gov.st',
    returnPath: 'bounces@avisa.gov.st',
    tlsAllowUntrusted: true,
    maxConnections: 2,
    connectTimeoutMs: 3_000,
    timeoutMs: 5_000,
    credentials: (ref) => credentialsFrom(ENV, ref),
    ...overrides,
  };
}

const opened: SmtpTransports[] = [];
function handlerWith(config: SmtpConfig = smtpConfig()) {
  const transports = smtpTransports(config);
  opened.push(transports);
  return { transports, handler: smtpEmailHandler({ config, transports, logger: logs.logger }) };
}

function delivery(overrides: Partial<DeliveryToSend> = {}): DeliveryToSend {
  return {
    deliveryId: randomUUID(),
    notificationId: randomUUID(),
    channel: 'email',
    systemId: randomUUID(),
    systemDisplayName: 'GovPay',
    systemEmailReplyTo: null,
    systemEmailLogoUrl: null,
    attempts: 0,
    providerReference: null,
    providerSerial: '1',
    ambiguousAttempts: 0,
    highPriority: false,
    confidential: false,
    recipient: { phone: null, email: RECIPIENT, userId: null },
    smsSenderId: null,
    smsSenderName: null,
    emailSenderId: null,
    emailSender: null,
    content: {
      smsText: null,
      emailSubject: 'Pagamento recebido',
      emailText: null,
      emailHtml: '<p>Recebemos <b>1 500,00 STN</b>.</p>',
      inappTitle: null,
      inappBody: null,
      inappLink: null,
    },
    ...overrides,
  };
}

const send = (handler: ReturnType<typeof handlerWith>['handler'], d: DeliveryToSend) =>
  handler.send(d, { signal: new AbortController().signal });

const idOf = (d: DeliveryToSend) => `${d.deliveryId}@avisa.gov.st`;

// --- a TCP proxy that can cut the connection ------------------------------------------

interface Proxy {
  port: number;
  /** Cut every connection once the client has sent this many bytes; null: never. */
  dropAfterBytes: number | null;
  close(): Promise<void>;
}

async function startProxy(targetPort: number): Promise<Proxy> {
  const sockets = new Set<Socket>();
  const proxy: Proxy = { port: 0, dropAfterBytes: null, close: () => Promise.resolve() };
  const server: Server = createServer((client) => {
    const upstream = connect(targetPort, host);
    sockets.add(client).add(upstream);
    let sent = 0;
    upstream.pipe(client);
    client.on('data', (chunk: Buffer) => {
      sent += chunk.length;
      if (proxy.dropAfterBytes !== null && sent > proxy.dropAfterBytes) {
        client.destroy();
        upstream.destroy();
        return;
      }
      upstream.write(chunk);
    });
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('close', end).on('error', end);
    upstream.on('close', end).on('error', end);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  proxy.port = (server.address() as AddressInfo).port;
  proxy.close = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  };
  return proxy;
}

// --- setup ----------------------------------------------------------------------------

beforeAll(async () => {
  [mailpit, plainMailpit] = await Promise.all([startMailpit(true), startMailpit(false)]);
  host = mailpit.getHost();
  smtpPort = mailpit.getMappedPort(1025);
  api = `http://${host}:${String(mailpit.getMappedPort(8025))}`;
}, 180_000);

afterAll(async () => {
  for (const transports of opened) transports.close();
  await Promise.all([mailpit.stop(), plainMailpit.stop()]);
}, 60_000);

beforeEach(async () => {
  await chaos({});
  await mailpitApi('DELETE', '/api/v1/messages');
});

describe('SMTP handler: what goes out', () => {
  it('is sent as the system, with both parts, our Message-ID and headers', async () => {
    const { handler } = handlerWith();
    const d = delivery({ systemEmailReplyTo: 'apoio@govpay.gov.st' });

    expect(await send(handler, d)).toEqual({
      outcome: 'sent',
      providerRef: `<${idOf(d)}>`,
      providerStatus: '250',
    });

    const message = await storedMessage(idOf(d));
    expect(message.From).toEqual({ Name: 'GovPay', Address: 'noreply@avisa.gov.st' });
    expect(message.To.map((t) => t.Address)).toEqual([RECIPIENT]);
    expect(message.ReplyTo.map((t) => t.Address)).toEqual(['apoio@govpay.gov.st']);
    expect(message.Subject).toBe('Pagamento recebido');
    expect(message.HTML).toContain('<b>1 500,00 STN</b>');
    // The text part is made from the HTML and framed by the shared layout.
    expect(message.Text.replace(/[ \t]*\r?\n/g, '\n').trim()).toBe(
      [
        'GovPay',
        '',
        'Recebemos 1 500,00 STN.',
        '',
        '--',
        'Enviado pelo Avisa, o serviço de notificações do Governo de São Tomé e Príncipe.',
        'Pode responder a este email: a resposta chega a GovPay.',
      ].join('\n'),
    );
    expect(message.HTML).toContain('Enviado pelo Avisa');
    const headers = await headersOf(message);
    expect(headers['Auto-Submitted']).toEqual(['auto-generated']);
    expect(headers['X-Avisa-Notification']).toEqual([d.notificationId]);
    expect(headers['Content-Type']?.[0]).toMatch(/^multipart\/alternative/);
  });

  it('makes the HTML part from a text-only message', async () => {
    const { handler } = handlerWith();
    const d = delivery({
      content: { ...delivery().content, emailHtml: null, emailText: 'Olá <Joana>.\n\nObrigado.' },
    });

    expect((await send(handler, d)).outcome).toBe('sent');
    const message = await storedMessage(idOf(d));
    const text = message.Text.replace(/[ \t]*\r?\n/g, '\n').trim();
    expect(text).toContain('Olá <Joana>.\n\nObrigado.');
    expect(text).toContain('Não responda a este email.');
    expect(message.HTML).toContain('<p style="margin:0 0 16px">Olá &lt;Joana&gt;.</p>');
  });

  it("sends from the delivery's sender with its own login, one pooled transport each", async () => {
    const { handler, transports } = handlerWith();
    const own = delivery({
      emailSender: { address: 'govpay@avisa.gov.st', credentialRef: 'SMTP_GOVPAY' },
    });
    const fallback = delivery();

    expect((await send(handler, own)).outcome).toBe('sent');
    expect((await send(handler, fallback)).outcome).toBe('sent');
    expect((await send(handler, delivery())).outcome).toBe('sent');

    expect((await storedMessage(idOf(own))).From.Address).toBe('govpay@avisa.gov.st');
    expect((await storedMessage(idOf(fallback))).From.Address).toBe('noreply@avisa.gov.st');
    expect(transports.refs().sort()).toEqual(['SMTP', 'SMTP_GOVPAY']);
  });

  it('retries, with an alert, when a sender has no login configured', async () => {
    const { handler } = handlerWith();
    const d = delivery({
      emailSender: { address: 'sns@avisa.gov.st', credentialRef: 'SMTP_SNS' },
    });

    expect(await send(handler, d)).toEqual({ outcome: 'retry', errorCode: 'SMTP_NO_CREDENTIALS' });
    expect(logs.lines()).toContainEqual(
      expect.objectContaining({ alert: 'smtp-config', credentialRef: 'SMTP_SNS' }),
    );
  });
});

describe('SMTP handler: refusals', () => {
  it('fails for good on a forced 5xx, and nothing is stored', async () => {
    const { handler } = handlerWith();
    await chaos({ Recipient: { ErrorCode: 550, Probability: 100 } });

    expect(await send(handler, delivery())).toEqual({
      outcome: 'failed',
      errorCode: 'SMTP_550',
      providerStatus: '550',
    });
    expect(await storedMessages()).toEqual([]);
  });

  it('retries a forced 4xx', async () => {
    const { handler } = handlerWith();
    await chaos({ Recipient: { ErrorCode: 451, Probability: 100 } });

    expect(await send(handler, delivery())).toEqual({
      outcome: 'retry',
      errorCode: 'SMTP_451',
      providerStatus: '451',
    });
  });

  it('retries a refused login, with an alert, and the worker is not ready', async () => {
    const { handler, transports } = handlerWith();
    await chaos({ Authentication: { ErrorCode: 535, Probability: 100 } });

    expect(await send(handler, delivery())).toMatchObject({
      outcome: 'retry',
      errorCode: 'SMTP_AUTH_535',
    });
    expect(logs.lines()).toContainEqual(
      expect.objectContaining({ alert: 'smtp-config', errorCode: 'SMTP_AUTH_535' }),
    );

    const check = smtpCheck(transports, { okForMs: 0, failedForMs: 0 });
    const health: HttpServer = workerHealthServer({
      logger: logs.logger,
      readiness: [check],
      isShuttingDown: () => false,
      timeoutMs: 8_000,
    });
    health.listen(0, '127.0.0.1');
    await once(health, 'listening');
    const url = `http://127.0.0.1:${String((health.address() as AddressInfo).port)}/health/ready`;
    try {
      const down = await fetch(url);
      expect(down.status).toBe(503);
      expect(down.headers.get('content-type')).toBe('application/problem+json');
      expect(await down.json()).toMatchObject({ checks: { smtp: 'down' } });

      await chaos({});
      const up = await fetch(url);
      expect(up.status).toBe(200);
      expect(await up.json()).toEqual({ status: 'ok', checks: { smtp: 'up' } });
    } finally {
      health.close();
    }
  });
});

describe('SMTP handler: connection and TLS problems', () => {
  it('retries a connection dropped mid-message; the resend has the same Message-ID', async () => {
    const proxy = await startProxy(smtpPort);
    try {
      const { handler } = handlerWith(smtpConfig({ host: '127.0.0.1', port: proxy.port }));
      // Far more than the TLS handshake and commands: the cut falls inside the message.
      const d = delivery({
        content: { ...delivery().content, emailHtml: `<p>${'Linha de texto. '.repeat(4_000)}</p>` },
      });
      proxy.dropAfterBytes = 8_000;

      const dropped: HandlerResult = await send(handler, d);
      expect(dropped.outcome).toBe('retry');
      expect(dropped.errorCode).toMatch(/^SMTP_(CONNECTION|TIMEOUT)$/);
      expect(await storedMessages()).toEqual([]);

      proxy.dropAfterBytes = null;
      expect(await send(handler, d)).toMatchObject({
        outcome: 'sent',
        providerRef: `<${idOf(d)}>`,
      });
      expect((await storedMessage(idOf(d))).Subject).toBe('Pagamento recebido');
    } finally {
      await proxy.close();
    }
  });

  it('never sends in clear to a server without STARTTLS', async () => {
    const { handler } = handlerWith(
      smtpConfig({ host: plainMailpit.getHost(), port: plainMailpit.getMappedPort(1025) }),
    );

    expect(await send(handler, delivery())).toMatchObject({
      outcome: 'retry',
      errorCode: 'SMTP_TLS',
    });
    const plainApi = `http://${plainMailpit.getHost()}:${String(plainMailpit.getMappedPort(8025))}`;
    const list = (await (await fetch(`${plainApi}/api/v1/messages`)).json()) as {
      messages: unknown[];
    };
    expect(list.messages).toEqual([]);
  });

  it('refuses a certificate it does not trust', async () => {
    const { handler } = handlerWith(smtpConfig({ tlsAllowUntrusted: false }));

    expect(await send(handler, delivery())).toMatchObject({
      outcome: 'retry',
      errorCode: 'SMTP_TLS',
    });
    expect(await storedMessages()).toEqual([]);
  });
});

describe('SMTP handler: logs', () => {
  it('never logs a password, the message body or the full recipient address', () => {
    const text = logs.text();
    expect(text).not.toContain(PASSWORDS.SMTP);
    expect(text).not.toContain(PASSWORDS.SMTP_GOVPAY);
    expect(text).not.toContain('1 500,00 STN');
    expect(text).not.toContain(RECIPIENT);
  });
});

// --- end to end -----------------------------------------------------------------------

describe('e-mail through the delivery worker (real PostgreSQL)', () => {
  let database: TestDatabase;
  let pool: pg.Pool;
  let apiQueue: QueueRuntime;

  beforeAll(async () => {
    database = await startTestDatabase({ avisaRoles: true });
    if (database.roles === undefined) throw new Error('no roles');
    const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
    if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
    pool = createPool({
      databaseUrl: database.roles.appUrl,
      applicationName: 'avisa-test-smtp',
      logger: logs.logger,
    });
    apiQueue = createQueueRuntime({
      databaseUrl: database.roles.appUrl,
      applicationName: 'avisa-test-smtp-q',
      logger: logs.logger,
    });
    apiQueue.start();
    await apiQueue.started();
  }, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

  afterAll(async () => {
    await apiQueue.stop().catch(() => undefined);
    await pool.end().catch(() => undefined);
    await database.stop();
  }, DATABASE_SETUP_TIMEOUT_MS);

  it("is sent from the system's sender and name, and stored as sent with its Message-ID", async () => {
    await pool.query(
      `INSERT INTO institutions (id, name, status, synced_at) VALUES ('inst-financas', 'Finanças', 'active', now())`,
    );
    const sender = await pool.query<{ id: string }>(
      `INSERT INTO email_senders (address, credential_ref) VALUES ('govpay@avisa.gov.st', 'SMTP_GOVPAY')
       RETURNING id`,
    );
    const system = await pool.query<{ id: string }>(
      `INSERT INTO systems (name, display_name, institution_id, email_sender_override_id, email_reply_to)
       VALUES ('govpay', 'GovPay — Finanças', 'inst-financas', $1, 'apoio@govpay.gov.st') RETURNING id`,
      [sender.rows[0]?.id],
    );
    const principal: SystemPrincipal = {
      kind: 'system',
      systemId: system.rows[0]?.id ?? '',
      systemName: 'govpay',
      institutionId: 'inst-financas',
      apiKeyPrefix: 'avisa_test0000',
    };
    const metrics = deliveryMetrics();
    const submit = notificationService({
      pool,
      notifications: pgNotificationRepository(pool),
      senders: pgSenderLookup(pool),
      templates: pgTemplateLookup(pool),
      templateService: templateService(),
      suppressions: pgSuppressionLookup(pool),
      stateMachine: deliveryStateMachine({
        pool,
        events: deliveryEventBus(logs.logger),
        metrics: deliveryMetrics(),
        logger: logs.logger,
      }),
      queue: pgBossDeliveryQueue(apiQueue),
      logger: logs.logger,
      contentRetentionDays: 90,
    });
    const config = smtpConfig();
    const transports = smtpTransports(config);
    opened.push(transports);
    const processor = deliveryProcessor({
      pool,
      repository: pgDeliveryRepository(),
      stateMachine: deliveryStateMachine({
        pool,
        events: deliveryEventBus(logs.logger),
        metrics,
        logger: logs.logger,
      }),
      handlers: { email: smtpEmailHandler({ config, transports, logger: logs.logger }) },
      metrics,
      logger: logs.logger,
      maxAttempts: { sms: 3, email: 3, inapp: 3 },
    });

    const { notification } = await submit.submit(principal, randomUUID(), {
      channels: ['email'],
      recipient: { email: RECIPIENT },
      text: { emailSubject: 'Recibo GP-1', emailText: 'Recebemos o seu pagamento.' },
    });
    const row = await pool.query<{ id: string }>(
      'SELECT id FROM deliveries WHERE notification_id = $1',
      [notification.id],
    );
    const deliveryId = row.rows[0]?.id ?? '';

    expect(
      await processor.process({
        id: deliveryId,
        data: { deliveryId, notificationId: notification.id, channel: 'email' },
        retryCount: 0,
        retryLimit: 5,
        signal: new AbortController().signal,
      }),
    ).toBe('sent');

    const stored = await pool.query<{ status: string; provider_reference: string }>(
      'SELECT status, provider_reference FROM deliveries WHERE id = $1',
      [deliveryId],
    );
    expect(stored.rows[0]).toEqual({
      status: 'sent',
      provider_reference: `<${deliveryId}@avisa.gov.st>`,
    });
    const message = await storedMessage(`${deliveryId}@avisa.gov.st`);
    expect(message.From).toEqual({ Name: 'GovPay — Finanças', Address: 'govpay@avisa.gov.st' });
    expect(message.ReplyTo.map((t) => t.Address)).toEqual(['apoio@govpay.gov.st']);
    expect((await headersOf(message))['X-Avisa-Notification']).toEqual([notification.id]);
  });
});
