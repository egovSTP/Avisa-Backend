/**
 * Real time on /me (T6.4) against a real PostgreSQL set up like production: two API
 * instances (each its own app, pool, stream hub and LISTEN connection) on one database,
 * served over real HTTP and read as a browser's EventSource would.
 *
 * - an item the inapp handler stores through instance A's pool reaches a client
 *   connected to instance B, through NOTIFY avisa_inbox, and the client on A as well;
 * - reconnecting with Last-Event-ID sends the items stored meanwhile, then live ones;
 * - the comment heartbeat arrives while nothing else happens;
 * - a State portal's stream ends when the person's token expires, a session stream when
 *   the person signs out;
 * - the stream needs a session (401 without), and a bad Last-Event-ID is a 400.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import pg from 'pg';
import { createApp } from '../../src/app.js';
import { createAuthenticators } from '../../src/auth/authenticators.js';
import { USER_TOKEN_HEADER } from '../../src/auth/me-auth.js';
import { newSessionId, SESSION_COOKIE, sessionKey } from '../../src/auth/session-cookies.js';
import type { DeliveryToSend } from '../../src/channels/handler.js';
import { inboxHandler } from '../../src/channels/inapp/inbox-handler.js';
import { createPool } from '../../src/db/pool.js';
import { withTransaction } from '../../src/db/transaction.js';
import type { SystemRecord } from '../../src/modules/api-keys/repository.js';
import { inboxEventBus } from '../../src/modules/inbox/events.js';
import { inboxListener, type InboxListener } from '../../src/modules/inbox/listener.js';
import { pgMeInboxRepository } from '../../src/modules/inbox/me-repository.js';
import { pgInboxRepository } from '../../src/modules/inbox/repository.js';
import { meFeature } from '../../src/modules/inbox/routes.js';
import { meInboxService } from '../../src/modules/inbox/service.js';
import { inboxStreams, type InboxStreams } from '../../src/modules/inbox/stream.js';
import {
  autenticaUserClaims,
  createSigner,
  fakeApiKeyLookup,
  keySetOf,
  mintToken,
  TEST_ROLES,
  testApiKeyConfig,
  testAutenticaConfig,
  type TestSigner,
} from '../support/auth.js';
import { memorySessionRepository, testLoginConfig } from '../support/sessions.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const HEARTBEAT_MS = 300;
const WAIT_MS = 10_000;

const { logger } = captureLogs();
let database: TestDatabase;
let superuser: pg.Client;
let autentica: TestSigner;
// Both instances share them, as they share the database in production.
const sessions = memorySessionRepository();
const apiKeys = fakeApiKeyLookup();
let govpaySystemId = '';
let govpayKey = '';

interface Instance {
  name: string;
  pool: pg.Pool;
  streams: InboxStreams;
  listener: InboxListener;
  server: Server;
  url: string;
}
const instances: Instance[] = [];
let a: Instance;
let b: Instance;

async function startInstance(name: string, appUrl: string): Promise<Instance> {
  const pool = createPool({ databaseUrl: appUrl, applicationName: `avisa-test-${name}`, logger });
  const service = meInboxService(pgMeInboxRepository(pool));
  const streams = inboxStreams({
    service,
    config: {
      heartbeatMs: HEARTBEAT_MS,
      maxPerUser: 5,
      resumeLimit: 100,
      retryMs: 500,
      sessionCheckMs: HEARTBEAT_MS,
    },
    logger,
    sessionLive: async (key) => (await sessions.find(key)) !== undefined,
  });
  const listener = inboxListener({
    databaseUrl: appUrl,
    applicationName: `avisa-test-${name}-inbox`,
    logger,
    onNotice: (notice) => {
      streams.notify(notice);
    },
    onConnected: () => {
      streams.resync();
    },
  });
  const app = createApp({
    nodeEnv: 'test',
    logger,
    readiness: [],
    authenticators: createAuthenticators({
      config: {
        apiKey: testApiKeyConfig(),
        autentica: testAutenticaConfig({ clockToleranceSeconds: 0 }),
        autenticaJwksUrl: new URL('http://127.0.0.1:9/never-used'),
        roles: TEST_ROLES,
        login: testLoginConfig(),
      },
      apiKeys,
      sessions,
      keys: keySetOf(autentica),
      logger,
    }),
    features: [meFeature(service, streams)],
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => {
      resolve(s);
    });
  });
  const { port } = server.address() as AddressInfo;
  const instance = {
    name,
    pool,
    streams,
    listener,
    server,
    url: `http://127.0.0.1:${String(port)}`,
  };
  instances.push(instance);
  return instance;
}

/** Waits until the instance's LISTEN is in place, so no NOTIFY is missed by the test. */
async function listening(instance: Instance): Promise<void> {
  instance.listener.start();
  const until = Date.now() + WAIT_MS;
  while (!instance.listener.isConnected()) {
    if (Date.now() > until) throw new Error(`${instance.name} never started listening`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function signIn(sub: string): Promise<string> {
  const cookie = newSessionId();
  const id = sessionKey(cookie);
  if (id === undefined) throw new Error('bad session id');
  await sessions.insert({
    id,
    sub,
    name: 'Pessoa de Teste',
    email: null,
    roles: [],
    institutionId: null,
    institutionName: null,
    sid: `sid-${randomBytes(4).toString('hex')}`,
    idToken: 'id-token',
  });
  return `${SESSION_COOKIE}=${cookie}`;
}

/** The inapp handler, as a worker runs it, on the given instance's pool. */
async function deliver(on: Instance, userId: string, title: string): Promise<string> {
  const { rows } = await superuser.query<{ id: string }>(
    `INSERT INTO notifications (system_id, idempotency_key, request_hash, recipient_user_id)
     VALUES ($1, $2, repeat('ab', 32), $3) RETURNING id`,
    [govpaySystemId, randomUUID(), userId],
  );
  const notificationId = rows[0]?.id ?? '';
  const handler = inboxHandler({
    repository: pgInboxRepository(),
    events: inboxEventBus(logger),
    linkDomains: ['gov.st'],
  });
  const delivery = {
    deliveryId: randomUUID(),
    notificationId,
    channel: 'inapp',
    systemId: govpaySystemId,
    highPriority: false,
    recipient: { phone: null, email: null, userId },
    content: { inappTitle: title, inappBody: 'Texto', inappLink: null },
  } as unknown as DeliveryToSend;
  const result = await withTransaction(on.pool, (db) =>
    handler.send(delivery, { db, signal: new AbortController().signal }),
  );
  expect(result.outcome).toBe('delivered');
  const stored = await superuser.query<{ id: string }>(
    'SELECT id FROM inbox_items WHERE notification_id = $1',
    [notificationId],
  );
  return stored.rows[0]?.id ?? '';
}

interface SseEvent {
  id: string | undefined;
  event: string;
  data: unknown;
}

/** An event-stream client: what EventSource does, without reconnecting by itself. */
interface Client {
  status: number;
  events: SseEvent[];
  /** Every raw block, comments included. */
  blocks: string[];
  /** Resolves when the server ends the stream. */
  ended: Promise<number>;
  waitFor(predicate: (events: SseEvent[]) => boolean, what: string): Promise<void>;
  close(): void;
}

async function connect(instance: Instance, headers: Record<string, string>): Promise<Client> {
  const abort = new AbortController();
  const response = await fetch(`${instance.url}/me/notifications/stream`, {
    headers: { Accept: 'text/event-stream', ...headers },
    signal: abort.signal,
  });
  const events: SseEvent[] = [];
  const blocks: string[] = [];
  const waiters = new Set<() => void>();
  const client: Client = {
    status: response.status,
    events,
    blocks,
    ended: Promise.resolve(0),
    async waitFor(predicate, what) {
      if (predicate(events)) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`timed out waiting for ${what}`));
        }, WAIT_MS);
        const check = () => {
          if (!predicate(events)) return;
          clearTimeout(timer);
          waiters.delete(check);
          resolve();
        };
        waiters.add(check);
      });
    },
    close() {
      abort.abort();
    },
  };
  if (response.status !== 200 || response.body === null) {
    await response.body?.cancel();
    return client;
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  client.ended = (async () => {
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return Date.now();
        buffer += value;
        let end = buffer.indexOf('\n\n');
        while (end !== -1) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          blocks.push(block);
          const fields = new Map<string, string>();
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) continue;
            const colon = line.indexOf(':');
            fields.set(line.slice(0, colon), line.slice(colon + 1).trimStart());
          }
          const event = fields.get('event');
          if (event !== undefined) {
            events.push({
              id: fields.get('id'),
              event,
              data: JSON.parse(fields.get('data') ?? 'null'),
            });
          }
          for (const waiter of [...waiters]) waiter();
          end = buffer.indexOf('\n\n');
        }
      }
    } catch {
      return Date.now();
    }
  })();
  return client;
}

const notifications = (events: SseEvent[]) => events.filter((e) => e.event === 'notification');

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  superuser = new pg.Client({ connectionString: database.url });
  await superuser.connect();

  await superuser.query(
    `INSERT INTO institutions (id, name, status, synced_at)
     VALUES ('inst-financas', 'Finanças', 'active', now())`,
  );
  const { rows } = await superuser.query<{ id: string }>(
    `INSERT INTO systems (name, display_name, institution_id, autentica_client_id)
     VALUES ('govpay', 'GovPay', 'inst-financas', 'govpay-portal') RETURNING id`,
  );
  govpaySystemId = rows[0]?.id ?? '';
  const govpay: SystemRecord = {
    id: govpaySystemId,
    name: 'govpay',
    institutionId: 'inst-financas',
    status: 'active',
    autenticaClientId: 'govpay-portal',
  };
  govpayKey = apiKeys.add(govpay).key;
  autentica = await createSigner('autentica-key');

  a = await startInstance('a', database.roles.appUrl);
  b = await startInstance('b', database.roles.appUrl);
  await Promise.all([listening(a), listening(b)]);
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  for (const instance of instances) {
    instance.streams.closeAll();
    await new Promise<void>((resolve) => {
      instance.server.close(() => {
        resolve();
      });
    });
    await instance.listener.stop();
    await instance.pool.end();
  }
  await superuser.end();
  await database.stop();
});

describe('GET /me/notifications/stream', () => {
  it('pushes an item stored through instance A to a client on instance B', async () => {
    const person = `user-${randomUUID()}`;
    const cookie = await signIn(person);
    const onB = await connect(b, { Cookie: cookie });
    const onA = await connect(a, { Cookie: cookie });
    try {
      expect(onB.status).toBe(200);
      // The stream starts with the count, once its resume has run.
      await onB.waitFor((e) => e.some((x) => x.event === 'unread-count'), 'the first count on B');
      await onA.waitFor((e) => e.some((x) => x.event === 'unread-count'), 'the first count on A');

      const itemId = await deliver(a, person, 'Pagamento recebido');

      for (const client of [onB, onA]) {
        await client.waitFor((e) => notifications(e).length === 1, 'the notification');
        await client.waitFor(
          (e) => e.filter((x) => x.event === 'unread-count').length === 2,
          'the new count',
        );
        const [pushed] = notifications(client.events);
        expect(pushed?.id).toBe(itemId);
        expect(pushed?.data).toMatchObject({
          id: itemId,
          system: { key: 'govpay', displayName: 'GovPay' },
          title: 'Pagamento recebido',
          body: 'Texto',
          readAt: null,
        });
        expect(client.events.at(-1)).toEqual({
          id: undefined,
          event: 'unread-count',
          data: { count: 1, bySystem: { govpay: 1 } },
        });
      }
    } finally {
      onB.close();
      onA.close();
    }
  });

  it("does not push one person's item to another", async () => {
    const person = `user-${randomUUID()}`;
    const other = await connect(b, { Cookie: await signIn(`user-${randomUUID()}`) });
    try {
      await other.waitFor((e) => e.length === 1, 'the first count');
      await deliver(a, person, 'Só para a outra pessoa');
      // A heartbeat later still nothing: the notice was for someone else.
      const blocks = other.blocks.length;
      await new Promise((resolve) => setTimeout(resolve, HEARTBEAT_MS * 3));
      expect(other.blocks.length).toBeGreaterThan(blocks);
      expect(notifications(other.events)).toEqual([]);
    } finally {
      other.close();
    }
  });

  it('resumes after Last-Event-ID, then goes on live', async () => {
    const person = `user-${randomUUID()}`;
    const cookie = await signIn(person);
    const first = await connect(b, { Cookie: cookie });
    await first.waitFor((e) => e.length === 1, 'the first count');
    const seen = await deliver(a, person, 'Primeira');
    await first.waitFor((e) => notifications(e).length === 1, 'the first item');
    expect(notifications(first.events)[0]?.id).toBe(seen);
    first.close();
    await first.ended;

    // Stored while the client was away.
    const missed = [await deliver(a, person, 'Segunda'), await deliver(a, person, 'Terceira')];

    const again = await connect(a, { Cookie: cookie, 'Last-Event-ID': seen });
    try {
      await again.waitFor((e) => notifications(e).length === 2, 'the missed items');
      await again.waitFor((e) => e.some((x) => x.event === 'unread-count'), 'the count');
      expect(again.events.map((e) => [e.event, e.id])).toEqual([
        ['notification', missed[0]],
        ['notification', missed[1]],
        ['unread-count', undefined],
      ]);
      expect(again.events[2]?.data).toEqual({ count: 3, bySystem: { govpay: 3 } });

      const live = await deliver(b, person, 'Quarta');
      await again.waitFor((e) => notifications(e).length === 3, 'the live item');
      expect(notifications(again.events)[2]?.id).toBe(live);
    } finally {
      again.close();
    }
  });

  it('writes a comment heartbeat while nothing happens', async () => {
    const client = await connect(b, { Cookie: await signIn(`user-${randomUUID()}`) });
    try {
      const started = Date.now();
      await client.waitFor(
        () => client.blocks.filter((x) => x === ': heartbeat').length >= 2,
        'two heartbeats',
      );
      expect(Date.now() - started).toBeGreaterThanOrEqual(HEARTBEAT_MS * 2 - 50);
      expect(client.blocks[0]).toBe('retry: 500');
    } finally {
      client.close();
    }
  });

  it("ends a State portal's stream when the person's token expires", async () => {
    const person = `user-${randomUUID()}`;
    const exp = Math.floor(Date.now() / 1000) + 2;
    const token = await mintToken(autenticaUserClaims({ sub: person, azp: 'govpay-portal' }), {
      signer: autentica,
      expiresIn: exp - Math.floor(Date.now() / 1000),
    });
    const client = await connect(a, { 'X-API-Key': govpayKey, [USER_TOKEN_HEADER]: token });
    try {
      expect(client.status).toBe(200);
      await client.waitFor((e) => e.length === 1, 'the first count');
      const endedAt = await client.ended;
      expect(endedAt).toBeGreaterThanOrEqual(exp * 1000);
      expect(endedAt).toBeLessThan(exp * 1000 + 2_000);

      // Coming back with the same token: refused, so the portal fetches a fresh one.
      const again = await connect(a, { 'X-API-Key': govpayKey, [USER_TOKEN_HEADER]: token });
      expect(again.status).toBe(401);
    } finally {
      client.close();
    }
  });

  it('ends a session stream once the person signs out', async () => {
    const cookie = await signIn(`user-${randomUUID()}`);
    const client = await connect(b, { Cookie: cookie });
    const key = sessionKey(cookie.slice(SESSION_COOKIE.length + 1)) ?? '';
    try {
      await client.waitFor((e) => e.length === 1, 'the first count');
      const signedOut = Date.now();
      await sessions.delete([key]);
      // Checked on a heartbeat (every sessionCheckMs).
      const endedAt = await client.ended;
      expect(endedAt - signedOut).toBeLessThan(HEARTBEAT_MS * 4);
    } finally {
      client.close();
    }
  });

  it('needs a session, and a well-formed Last-Event-ID', async () => {
    const anonymous = await connect(a, {});
    expect(anonymous.status).toBe(401);
    const bad = await connect(a, {
      Cookie: await signIn(`user-${randomUUID()}`),
      'Last-Event-ID': 'not-an-id',
    });
    expect(bad.status).toBe(400);
  });
});
