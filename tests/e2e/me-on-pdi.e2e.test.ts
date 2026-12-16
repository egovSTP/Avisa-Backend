/**
 * The full path of a portal's inbox through the PDI (T8.3), against staging, on demand:
 *
 *   npm run test:e2e        (environment: tests/e2e/config.ts, docs/pdi.md)
 *
 * System A sends an in-app notification to the test person; portal A's proxy, connected to
 * /me/notifications/stream through the PDI with A's API key and the person's token, gets
 * it within the budget (2 s), marks it read and sees the unread count drop. System B's
 * notification to the same person never reaches portal A.
 */
import { randomUUID } from 'node:crypto';
import { e2eConfig, type E2eConfig } from './config.js';
import {
  type Caller,
  openStream,
  pdiAppToken,
  pdiFetch,
  type SseStream,
  subjectOf,
  userToken,
} from './pdi-client.js';

interface UnreadCount {
  count: number;
  bySystem: Record<string, number>;
}
interface InboxItem {
  id: string;
  system: { key: string; displayName: string };
  body: string;
  readAt: string | null;
}

let config: E2eConfig;
let portalA: Caller;
let systemA: Caller;
let systemB: Caller;
let userId: string;
let stream: SseStream;
const created: string[] = [];

/** A unique text, so this run's items are told apart from anything else in the inbox. */
const marker = (who: string) => `Teste e2e ${who} ${randomUUID()}`;

async function send(caller: Caller, text: string): Promise<{ id: string }> {
  const res = await pdiFetch(config, caller, '/notifications', {
    method: 'POST',
    headers: { 'Idempotency-Key': randomUUID() },
    body: { channels: ['inapp'], recipient: { userId }, text: { inapp: text } },
  });
  expect(res.status).toBe(202);
  return (await res.json()) as { id: string };
}

async function unreadCount(): Promise<UnreadCount> {
  const res = await pdiFetch(config, portalA, '/me/notifications/unread-count');
  expect(res.status).toBe(200);
  return (await res.json()) as UnreadCount;
}

/** Waits until the notification's in-app delivery is no longer queued. */
async function delivered(caller: Caller, id: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await pdiFetch(config, caller, `/notifications/${id}`);
    expect(res.status).toBe(200);
    const view = (await res.json()) as { deliveries: { channel: string; status: string }[] };
    const status = view.deliveries.find((d) => d.channel === 'inapp')?.status ?? 'queued';
    if (status !== 'queued' || Date.now() > deadline) return status;
    await new Promise((done) => setTimeout(done, 250));
  }
}

beforeAll(async () => {
  config = e2eConfig();
  const [appToken, token] = await Promise.all([pdiAppToken(config), userToken(config)]);
  userId = subjectOf(token);
  portalA = { appToken, apiKey: config.systemAApiKey, userToken: token };
  systemA = { appToken, apiKey: config.systemAApiKey };
  systemB = { appToken, apiKey: config.systemBApiKey };
  stream = await openStream(config, portalA, '/me/notifications/stream');
});

afterAll(async () => {
  stream.close();
  // Keep the test person's inbox short: remove what this run put in portal A's view.
  await Promise.allSettled(
    created.map((id) => pdiFetch(config, portalA, `/me/notifications/${id}`, { method: 'DELETE' })),
  );
});

test('the stream opens through the PDI as an unbuffered event stream', async () => {
  expect(stream.status).toBe(200);
  expect(stream.headers.get('content-type')).toMatch(/^text\/event-stream/);
  expect(stream.headers.get('content-encoding')).toBeNull();
  // The first event comes at once: the counts.
  const first = await stream.next((e) => e.event === 'unread-count', 5_000);
  expect(JSON.parse(first.data)).toEqual(
    expect.objectContaining({ count: expect.any(Number) as number }),
  );
});

test('a notification from system A reaches portal A within the budget, then is read', async () => {
  const text = marker('A');
  const started = performance.now();
  const { id } = await send(systemA, text);

  const event = await stream.next(
    (e) => e.event === 'notification' && (JSON.parse(e.data) as InboxItem).body === text,
    config.deliveryBudgetMs + 3_000,
  );
  const elapsed = event.at - started;
  const item = JSON.parse(event.data) as InboxItem;
  created.push(item.id);
  expect(event.id).toBe(item.id);
  expect(item.readAt).toBeNull();
  expect(elapsed).toBeLessThanOrEqual(config.deliveryBudgetMs);
  expect(await delivered(systemA, id, 5_000)).toBe('delivered');

  // An unread-count event follows the item.
  await stream.next((e) => e.event === 'unread-count' && e.at >= event.at, 5_000);

  const before = await unreadCount();
  const read = await pdiFetch(config, portalA, `/me/notifications/${item.id}/read`, {
    method: 'POST',
  });
  expect(read.status).toBe(204);
  const after = await unreadCount();
  expect(after.count).toBe(before.count - 1);
});

test("portal A never sees system B's notification to the same person", async () => {
  const text = marker('B');
  const { id } = await send(systemB, text);
  expect(await delivered(systemB, id, 10_000)).toBe('delivered');
  // Time enough for the item to have reached the stream, had it been portal A's.
  await new Promise((done) => setTimeout(done, config.deliveryBudgetMs));

  expect(stream.events.some((e) => e.data.includes(text))).toBe(false);
  const list = await pdiFetch(config, portalA, '/me/notifications?limit=100');
  expect(list.status).toBe(200);
  const page = (await list.json()) as { items: InboxItem[] };
  expect(page.items.some((item) => item.body === text)).toBe(false);
  // Everything portal A sees comes from one system: its own.
  expect(new Set(page.items.map((item) => item.system.key)).size).toBeLessThanOrEqual(1);
  expect(Object.keys((await unreadCount()).bySystem).length).toBeLessThanOrEqual(1);
});

test('without the person’s token the PDI path is refused by Avisa', async () => {
  const res = await pdiFetch(config, systemA, '/me/notifications/unread-count');
  expect(res.status).toBe(401);
  expect(res.headers.get('content-type')).toMatch(/^application\/problem\+json/);
});

test('a browser preflight cannot get the API key or the person’s token through', async () => {
  const res = await fetch(`${config.pdiBaseUrl}/me/notifications/unread-count`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://portal-de-teste.example',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization,x-api-key,x-user-token',
    },
  });
  const allowed = (res.headers.get('access-control-allow-headers') ?? '').toLowerCase();
  expect(allowed).not.toContain('x-user-token');
  expect(allowed).not.toContain('x-api-key');
  expect(res.headers.get('access-control-allow-credentials')).not.toBe('true');
});

test('heartbeats come through the PDI while nothing happens', async () => {
  const seen = stream.comments;
  // INBOX_STREAM_HEARTBEAT_SECONDS is 20 by default.
  await new Promise((done) => setTimeout(done, 25_000));
  expect(stream.comments).toBeGreaterThan(seen);
}, 40_000);

// Longer than the PDI's 180 s idle timeout: E2E_LONG_IDLE=1 to run it.
(process.env.E2E_LONG_IDLE === '1' ? test : test.skip)(
  'an idle stream outlives the PDI socket timeout',
  async () => {
    const idle = await openStream(config, portalA, '/me/notifications/stream');
    try {
      await new Promise((done) => setTimeout(done, 200_000));
      const text = marker('idle');
      await send(systemA, text);
      const event = await idle.next(
        (e) => e.event === 'notification' && (JSON.parse(e.data) as InboxItem).body === text,
        config.deliveryBudgetMs + 3_000,
      );
      created.push((JSON.parse(event.data) as InboxItem).id);
    } finally {
      idle.close();
    }
  },
  240_000,
);
