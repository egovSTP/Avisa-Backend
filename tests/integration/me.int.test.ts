/**
 * The /me API (T6.3) against a real PostgreSQL set up like production (migrations as
 * avisa_migrator, queries as avisa_app), through the real app and the `me` access:
 *
 * - pagination is stable while new items arrive, also between items created in the
 *   same millisecond;
 * - the system and unread filters, alone and together;
 * - another person's item answers 404 (read, delete), and is left untouched;
 * - read is idempotent; read-all for one system leaves the others unread;
 * - the unread count agrees with the list after reads, read-all and removals;
 * - removed items never come back; the row stays;
 * - a State portal sees, counts, reads and removes only what its own system sent.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import pg from 'pg';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { createAuthenticators } from '../../src/auth/authenticators.js';
import { CSRF_HEADER } from '../../src/auth/csrf.js';
import { USER_TOKEN_HEADER } from '../../src/auth/me-auth.js';
import { newSessionId, SESSION_COOKIE, sessionKey } from '../../src/auth/session-cookies.js';
import { createPool } from '../../src/db/pool.js';
import type { SystemRecord } from '../../src/modules/api-keys/repository.js';
import { pgMeInboxRepository } from '../../src/modules/inbox/me-repository.js';
import { meFeature } from '../../src/modules/inbox/routes.js';
import { meInboxService } from '../../src/modules/inbox/service.js';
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
import {
  memorySessionRepository,
  TEST_FRONTEND_ORIGIN,
  testLoginConfig,
} from '../support/sessions.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const { logger } = captureLogs();
let database: TestDatabase;
let superuser: pg.Client;
let pool: pg.Pool;
let app: Express;
let autentica: TestSigner;
const sessions = memorySessionRepository();
const apiKeys = fakeApiKeyLookup();

/** System ids, by key. */
const systems = { govpay: '', saude: '' };
let govpayKey = '';

interface Item {
  id: string;
  system: { key: string; displayName: string };
  title: string | null;
  body: string | null;
  link: string | null;
  priority: string;
  createdAt: string;
  readAt: string | null;
}
interface Page {
  items: Item[];
  nextCursor: string | null;
}
interface UnreadCount {
  count: number;
  bySystem: Record<string, number>;
}

/** Stores an inbox item directly (the inapp channel is tested in inbox.int.test.ts). */
async function seed(
  userId: string,
  system: keyof typeof systems,
  options: { createdAt?: string; read?: boolean; title?: string } = {},
): Promise<string> {
  const { rows } = await superuser.query<{ id: string }>(
    `WITH n AS (
       INSERT INTO notifications (system_id, idempotency_key, request_hash, recipient_user_id)
       VALUES ($1, $2, repeat('ab', 32), $3) RETURNING id
     )
     INSERT INTO inbox_items (user_id, notification_id, system_id, title, body, link,
                              created_at, read_at)
     SELECT $3, n.id, $1, $4, 'Texto', 'https://govpay.gov.st/r/1',
            COALESCE($5::timestamptz, now()), CASE WHEN $6 THEN now() END
       FROM n
     RETURNING id`,
    [
      systems[system],
      randomUUID(),
      userId,
      options.title ?? 'Pagamento recebido',
      options.createdAt ?? null,
      options.read === true,
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('seed failed');
  return id;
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

type Method = 'get' | 'post' | 'delete';

/** Avisa-Frontend, as the browser sends it (session cookie, Origin, CSRF header). */
function as(cookie: string, method: Method, path: string, body?: object) {
  const req = request(app)
    [method](path)
    .set('Cookie', cookie)
    .set('Origin', TEST_FRONTEND_ORIGIN)
    .set(CSRF_HEADER.name, CSRF_HEADER.value);
  return body === undefined ? req : req.send(body);
}

/** GovPay's portal backend, for the person (their token issued to govpay-portal). */
async function asPortal(sub: string, method: Method, path: string, body?: object) {
  const token = await mintToken(autenticaUserClaims({ sub, azp: 'govpay-portal' }), {
    signer: autentica,
  });
  const req = request(app)[method](path).set('X-API-Key', govpayKey).set(USER_TOKEN_HEADER, token);
  return body === undefined ? req : req.send(body);
}

async function list(cookie: string, query = ''): Promise<Page> {
  const res = await as(cookie, 'get', `/me/notifications${query}`);
  expect(res.status).toBe(200);
  return res.body as Page;
}

async function unread(cookie: string): Promise<UnreadCount> {
  const res = await as(cookie, 'get', '/me/notifications/unread-count');
  expect(res.status).toBe(200);
  return res.body as UnreadCount;
}

/** Every page, following nextCursor. */
async function all(cookie: string, query: string, limit: number): Promise<Item[]> {
  const items: Item[] = [];
  let cursor: string | null = null;
  do {
    const sep = query === '' ? '?' : '&';
    const page: Page = await list(
      cookie,
      `${query}${sep}limit=${String(limit)}${cursor === null ? '' : `&cursor=${cursor}`}`,
    );
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return items;
}

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);

  superuser = new pg.Client({ connectionString: database.url });
  await superuser.connect();
  pool = createPool({
    databaseUrl: database.roles.appUrl,
    applicationName: 'avisa-test-me',
    logger,
  });

  await superuser.query(
    `INSERT INTO institutions (id, name, status, synced_at)
     VALUES ('inst-financas', 'Finanças', 'active', now()), ('inst-saude', 'Saúde', 'active', now())`,
  );
  const inserted = await superuser.query<{ id: string; name: string }>(
    `INSERT INTO systems (name, display_name, institution_id, autentica_client_id)
     VALUES ('govpay', 'GovPay', 'inst-financas', 'govpay-portal'),
            ('saude', 'Portal da Saúde', 'inst-saude', 'saude-portal')
     RETURNING id, name`,
  );
  for (const row of inserted.rows) systems[row.name as keyof typeof systems] = row.id;
  const govpay: SystemRecord = {
    id: systems.govpay,
    name: 'govpay',
    institutionId: 'inst-financas',
    status: 'active',
    autenticaClientId: 'govpay-portal',
  };
  govpayKey = apiKeys.add(govpay).key;

  autentica = await createSigner('autentica-key');
  app = createApp({
    nodeEnv: 'test',
    logger,
    readiness: [],
    authenticators: createAuthenticators({
      config: {
        apiKey: testApiKeyConfig(),
        autentica: testAutenticaConfig(),
        autenticaJwksUrl: new URL('http://127.0.0.1:9/never-used'),
        roles: TEST_ROLES,
        login: testLoginConfig(),
      },
      apiKeys,
      sessions,
      keys: keySetOf(autentica),
      logger,
    }),
    features: [meFeature(meInboxService(pgMeInboxRepository(pool)))],
  });
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await pool.end();
  await superuser.end();
  await database.stop();
});

describe('GET /me/notifications', () => {
  it('pages newest first, stable while new items arrive', async () => {
    const person = `user-${randomUUID()}`;
    const cookie = await signIn(person);
    const seeded: string[] = [];
    for (let i = 0; i < 23; i += 1) {
      // A minute apart, oldest first.
      seeded.push(
        await seed(person, i % 2 === 0 ? 'govpay' : 'saude', {
          createdAt: new Date(Date.UTC(2026, 11, 1, 10, i)).toISOString(),
        }),
      );
    }
    const newestFirst = [...seeded].reverse();

    const first = await list(cookie, '?limit=10');
    expect(first.items.map((item) => item.id)).toEqual(newestFirst.slice(0, 10));
    expect(first.nextCursor).not.toBeNull();

    // New notifications arrive between pages: they go on top, not into the next page.
    const late = [await seed(person, 'govpay'), await seed(person, 'saude')];

    const rest: string[] = [];
    let cursor = first.nextCursor;
    while (cursor !== null) {
      const page = await list(cookie, `?limit=10&cursor=${cursor}`);
      rest.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    }
    expect(rest).toEqual(newestFirst.slice(10));

    const again = await list(cookie, '?limit=2');
    expect(again.items.map((item) => item.id)).toEqual([...late].reverse());
  });

  it('keeps items created in the same millisecond apart (microseconds, then id)', async () => {
    const person = `user-${randomUUID()}`;
    const cookie = await signIn(person);
    const ids = [
      await seed(person, 'govpay', { createdAt: '2026-12-02T10:00:00.123100Z' }),
      await seed(person, 'govpay', { createdAt: '2026-12-02T10:00:00.123400Z' }),
      await seed(person, 'govpay', { createdAt: '2026-12-02T10:00:00.123400Z' }),
      await seed(person, 'govpay', { createdAt: '2026-12-02T10:00:00.123900Z' }),
      await seed(person, 'govpay', { createdAt: '2026-12-02T10:00:00.123900Z' }),
    ];
    const paged = await all(cookie, '', 1);
    expect(paged.map((item) => item.id).sort()).toEqual([...ids].sort());
    expect(new Set(paged.map((item) => item.id)).size).toBe(ids.length);
    // Same order as one page.
    const whole = await list(cookie, '?limit=50');
    expect(paged.map((item) => item.id)).toEqual(whole.items.map((item) => item.id));
  });

  it('shows the item with its system, and no other person’s', async () => {
    const person = `user-${randomUUID()}`;
    const other = `user-${randomUUID()}`;
    const cookie = await signIn(person);
    const id = await seed(person, 'saude', { title: 'Consulta marcada' });
    await seed(other, 'saude');

    const page = await list(cookie);
    expect(page).toEqual({
      items: [
        {
          id,
          system: { key: 'saude', displayName: 'Portal da Saúde' },
          title: 'Consulta marcada',
          body: 'Texto',
          link: 'https://govpay.gov.st/r/1',
          priority: 'normal',
          createdAt: expect.any(String) as string,
          readAt: null,
          confidential: false,
          expired: false,
          openedAt: null,
        },
      ],
      nextCursor: null,
    });
  });

  it('filters by system, by unread, and both', async () => {
    const person = `user-${randomUUID()}`;
    const cookie = await signIn(person);
    const govUnread = await seed(person, 'govpay');
    const govRead = await seed(person, 'govpay', { read: true });
    const saudeUnread = await seed(person, 'saude');
    const saudeRead = await seed(person, 'saude', { read: true });
    const ids = async (query: string) =>
      (await list(cookie, query)).items.map((item) => item.id).sort();

    expect(await ids('?system=govpay')).toEqual([govUnread, govRead].sort());
    expect(await ids('?unread=true')).toEqual([govUnread, saudeUnread].sort());
    expect(await ids('?unread=false')).toEqual([govUnread, govRead, saudeUnread, saudeRead].sort());
    expect(await ids('?system=saude&unread=true')).toEqual([saudeUnread]);
    expect(await ids('?system=desconhecido')).toEqual([]);
  });

  it('refuses a bad limit, cursor or filter (400), and unknown parameters', async () => {
    const cookie = await signIn(`user-${randomUUID()}`);
    for (const query of [
      '?limit=51',
      '?limit=0',
      '?limit=abc',
      '?cursor=nope',
      `?cursor=${Buffer.from('1|x').toString('base64url')}`,
      '?unread=yes',
      '?userId=someone',
    ]) {
      const res = await as(cookie, 'get', `/me/notifications${query}`);
      expect([query, res.status]).toEqual([query, 400]);
    }
  });

  it('is not cached, and needs a session', async () => {
    const cookie = await signIn(`user-${randomUUID()}`);
    const res = await as(cookie, 'get', '/me/notifications');
    expect(res.headers['cache-control']).toBe('no-store');
    expect((await request(app).get('/me/notifications')).status).toBe(401);
  });
});

describe('reading and removing', () => {
  it('marks as read once: a repeat keeps the first date', async () => {
    const person = `user-${randomUUID()}`;
    const cookie = await signIn(person);
    const id = await seed(person, 'govpay');

    expect((await as(cookie, 'post', `/me/notifications/${id}/read`)).status).toBe(204);
    const first = (await list(cookie)).items[0]?.readAt;
    expect(first).not.toBeNull();
    expect((await as(cookie, 'post', `/me/notifications/${id}/read`)).status).toBe(204);
    expect((await list(cookie)).items[0]?.readAt).toBe(first);
  });

  it('answers 404 for another person’s item, and leaves it untouched', async () => {
    const owner = `user-${randomUUID()}`;
    const id = await seed(owner, 'govpay');
    const intruder = await signIn(`user-${randomUUID()}`);

    for (const [method, path] of [
      ['post', `/me/notifications/${id}/read`],
      ['delete', `/me/notifications/${id}`],
      ['post', `/me/notifications/${randomUUID()}/read`],
      ['delete', `/me/notifications/${randomUUID()}`],
    ] as const) {
      const res = await as(intruder, method, path);
      expect([path, res.status]).toEqual([path, 404]);
    }
    const row = await superuser.query<{ read_at: Date | null; deleted_at: Date | null }>(
      'SELECT read_at, deleted_at FROM inbox_items WHERE id = $1',
      [id],
    );
    expect(row.rows[0]).toEqual({ read_at: null, deleted_at: null });
    expect((await as(intruder, 'post', '/me/notifications/nope/read')).status).toBe(400);
  });

  it('removes softly: gone from the list and the count, the row stays', async () => {
    const person = `user-${randomUUID()}`;
    const cookie = await signIn(person);
    const kept = await seed(person, 'govpay');
    const removed = await seed(person, 'govpay');

    expect((await as(cookie, 'delete', `/me/notifications/${removed}`)).status).toBe(204);
    // A retried request succeeds again.
    expect((await as(cookie, 'delete', `/me/notifications/${removed}`)).status).toBe(204);
    expect((await list(cookie)).items.map((item) => item.id)).toEqual([kept]);
    expect((await list(cookie, '?unread=true')).items.map((item) => item.id)).toEqual([kept]);
    expect(await unread(cookie)).toEqual({ count: 1, bySystem: { govpay: 1 } });
    // A removed item cannot be read any more.
    expect((await as(cookie, 'post', `/me/notifications/${removed}/read`)).status).toBe(404);

    const row = await superuser.query<{ deleted_at: Date | null }>(
      'SELECT deleted_at FROM inbox_items WHERE id = $1',
      [removed],
    );
    expect(row.rows[0]?.deleted_at).toBeInstanceOf(Date);
  });

  it('marks all as read, or only one system’s', async () => {
    const person = `user-${randomUUID()}`;
    const cookie = await signIn(person);
    await seed(person, 'govpay');
    await seed(person, 'govpay');
    await seed(person, 'saude');
    await seed(person, 'saude', { read: true });
    expect(await unread(cookie)).toEqual({ count: 3, bySystem: { govpay: 2, saude: 1 } });

    const govpay = await as(cookie, 'post', '/me/notifications/read-all', { system: 'govpay' });
    expect(govpay.status).toBe(200);
    expect(govpay.body).toEqual({ updated: 2 });
    expect(await unread(cookie)).toEqual({ count: 1, bySystem: { saude: 1 } });

    const rest = await as(cookie, 'post', '/me/notifications/read-all');
    expect(rest.body).toEqual({ updated: 1 });
    expect(await unread(cookie)).toEqual({ count: 0, bySystem: {} });
    expect((await as(cookie, 'post', '/me/notifications/read-all')).body).toEqual({ updated: 0 });
  });

  it('keeps the unread count in step with the list', async () => {
    const person = `user-${randomUUID()}`;
    const cookie = await signIn(person);
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) ids.push(await seed(person, i % 3 === 0 ? 'saude' : 'govpay'));

    const agrees = async () => {
      const count = await unread(cookie);
      const unreadItems = await all(cookie, '?unread=true', 5);
      expect(count.count).toBe(unreadItems.length);
      const bySystem: Record<string, number> = {};
      for (const item of unreadItems) {
        bySystem[item.system.key] = (bySystem[item.system.key] ?? 0) + 1;
      }
      expect(count.bySystem).toEqual(bySystem);
    };

    await agrees();
    for (const id of ids.slice(0, 4)) await as(cookie, 'post', `/me/notifications/${id}/read`);
    await agrees();
    await as(cookie, 'delete', `/me/notifications/${ids[5] ?? ''}`);
    await agrees();
    await as(cookie, 'post', '/me/notifications/read-all', { system: 'saude' });
    await agrees();
  });

  it('needs the CSRF headers from the browser', async () => {
    const person = `user-${randomUUID()}`;
    const cookie = await signIn(person);
    const id = await seed(person, 'govpay');
    const res = await request(app).post(`/me/notifications/${id}/read`).set('Cookie', cookie);
    expect(res.status).toBe(403);
  });
});

describe('a State portal', () => {
  it('sees, counts and reads only what its own system sent', async () => {
    const person = `user-${randomUUID()}`;
    const gov = await seed(person, 'govpay');
    const saude = await seed(person, 'saude');

    const page = await asPortal(person, 'get', '/me/notifications');
    expect(page.status).toBe(200);
    expect((page.body as Page).items.map((item) => item.id)).toEqual([gov]);
    const filtered = await asPortal(person, 'get', '/me/notifications?system=saude');
    expect((filtered.body as Page).items).toEqual([]);

    const count = await asPortal(person, 'get', '/me/notifications/unread-count');
    expect(count.body).toEqual({ count: 1, bySystem: { govpay: 1 } });

    expect((await asPortal(person, 'post', `/me/notifications/${saude}/read`)).status).toBe(404);
    expect((await asPortal(person, 'delete', `/me/notifications/${saude}`)).status).toBe(404);
    const all = await asPortal(person, 'post', '/me/notifications/read-all');
    expect(all.body).toEqual({ updated: 1 });

    // The person's own view still has the other system's item, unread.
    const cookie = await signIn(person);
    expect(await unread(cookie)).toEqual({ count: 1, bySystem: { saude: 1 } });
  });

  it('acts only for the person in the token', async () => {
    const person = `user-${randomUUID()}`;
    const other = `user-${randomUUID()}`;
    const theirs = await seed(other, 'govpay');
    expect((await asPortal(person, 'post', `/me/notifications/${theirs}/read`)).status).toBe(404);
    const page = await asPortal(person, 'get', '/me/notifications');
    expect((page.body as Page).items).toEqual([]);
  });
});
