import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Request, Response } from 'express';
import type { UserPrincipal } from '../../auth/principal.js';
import type { Logger } from '../../logging/logger.js';
import { parseInboxNotice } from './listener.js';
import type { InboxItemView } from './schemas.js';
import type { UnreadCount } from './service.js';
import { inboxStreams, MAX_BUFFERED_BYTES, type InboxStreamConfig } from './stream.js';

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logger;

const id = (n: number) => `00000000-0000-7000-8000-${n.toString().padStart(12, '0')}`;

function view(n: number): InboxItemView {
  return {
    id: id(n),
    system: { key: 'govpay', displayName: 'GovPay' },
    title: `Item ${String(n)}`,
    body: 'Texto',
    link: null,
    priority: 'normal',
    createdAt: '2026-12-16T10:00:00.000Z',
    readAt: null,
    confidential: false,
    expired: false,
    openedAt: null,
  };
}

/** A person's inbox in memory, items 1..n; a portal sees only items of its system. */
function fakeService() {
  const items: { n: number; userId: string; systemId: string }[] = [];
  const visible = (user: UserPrincipal) =>
    items.filter(
      (i) =>
        i.userId === user.userId &&
        (user.portal === undefined || user.portal.systemId === i.systemId),
    );
  const service = {
    item: jest.fn((user: UserPrincipal, itemId: string) => {
      const found = visible(user).find((i) => id(i.n) === itemId);
      return Promise.resolve(found === undefined ? undefined : view(found.n));
    }),
    after: jest.fn((user: UserPrincipal, afterId: string, limit: number) => {
      const own = items.filter((i) => i.userId === user.userId);
      const position = own.find((i) => id(i.n) === afterId);
      if (position === undefined) return Promise.resolve([]);
      return Promise.resolve(
        visible(user)
          .filter((i) => i.n > position.n)
          .slice(-limit)
          .map((i) => view(i.n)),
      );
    }),
    newestId: jest.fn((user: UserPrincipal) => {
      const last = visible(user).at(-1);
      return Promise.resolve(last === undefined ? null : id(last.n));
    }),
    unreadCount: jest.fn((user: UserPrincipal): Promise<UnreadCount> =>
      Promise.resolve({ count: visible(user).length, bySystem: {} }),
    ),
  };
  return {
    service,
    add: (n: number, userId = 'u-1', systemId = 's-govpay') => {
      items.push({ n, userId, systemId });
    },
  };
}

/** Enough of Express's req and res for the hub. */
function fakeConnection() {
  const chunks: string[] = [];
  const listeners = new Map<string, (() => void)[]>();
  const headers: Record<string, string> = {};
  const flushHeaders = jest.fn();
  const res = {
    statusCode: 0,
    writableEnded: false,
    writableLength: 0,
    destroyed: false,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    set(values: Record<string, string>) {
      Object.assign(headers, values);
      return this;
    },
    flushHeaders,
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
    end() {
      this.writableEnded = true;
      for (const listener of listeners.get('close') ?? []) listener();
    },
    destroy() {
      this.destroyed = true;
    },
    on(event: string, listener: () => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return this;
    },
  };
  const req = { socket: { setNoDelay: jest.fn(), setKeepAlive: jest.fn(), setTimeout: jest.fn() } };
  return {
    req: req as unknown as Request,
    res: res as unknown as Response & typeof res,
    headers,
    flushHeaders,
    chunks,
    text: () => chunks.join(''),
    /** The events written so far, comments left out. */
    events: () =>
      chunks
        .join('')
        .split('\n\n')
        .filter((block) => block.includes('event: '))
        .map((block) => {
          const fields = Object.fromEntries(
            block
              .split('\n')
              .map((line) => [
                line.slice(0, line.indexOf(': ')),
                line.slice(line.indexOf(': ') + 2),
              ]),
          );
          return {
            id: fields.id,
            event: fields.event,
            data: JSON.parse(fields.data ?? 'null') as unknown,
          };
        }),
    /** The client goes away. */
    hangUp() {
      for (const listener of listeners.get('close') ?? []) listener();
    },
  };
}

const person = (overrides: Partial<UserPrincipal> = {}): UserPrincipal => ({
  kind: 'user',
  userId: 'u-1',
  roles: [],
  institutionId: undefined,
  ...overrides,
});

const CONFIG: InboxStreamConfig = { heartbeatMs: 20_000, maxPerUser: 2, resumeLimit: 3 };

/** Lets the stream's promise chain run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

describe('inboxStreams', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-16T10:00:00Z') });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('opens an unbuffered event stream and starts with the unread count', async () => {
    const { service, add } = fakeService();
    add(1);
    const hub = inboxStreams({ service, config: CONFIG, logger });
    const c = fakeConnection();

    hub.open(c.req, c.res, person(), undefined);
    await settle();

    expect(c.res.statusCode).toBe(200);
    expect(c.headers).toEqual({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    expect(c.flushHeaders).toHaveBeenCalled();
    expect(c.chunks[0]).toBe('retry: 3000\n\n');
    // Nothing to resume: no items, only the count.
    expect(c.events()).toEqual([
      { id: undefined, event: 'unread-count', data: { count: 1, bySystem: {} } },
    ]);
    expect(hub.stats()).toEqual({ open: 1, pushed: { notification: 0, 'unread-count': 1 } });
  });

  it('resumes after Last-Event-ID with the newest items, oldest first, then the count', async () => {
    const { service, add } = fakeService();
    for (let n = 1; n <= 6; n += 1) add(n);
    const hub = inboxStreams({ service, config: CONFIG, logger });
    const c = fakeConnection();

    hub.open(c.req, c.res, person(), id(1));
    await settle();

    // Five are newer; the limit is three: the newest three.
    expect(c.events().map((e) => [e.event, e.id])).toEqual([
      ['notification', id(4)],
      ['notification', id(5)],
      ['notification', id(6)],
      ['unread-count', undefined],
    ]);
    expect(c.events()[0]?.data).toEqual(view(4));
  });

  it('pushes a new item and the count, once, to every stream of the person', async () => {
    const { service, add } = fakeService();
    const hub = inboxStreams({ service, config: CONFIG, logger });
    const a = fakeConnection();
    const b = fakeConnection();
    const other = fakeConnection();
    hub.open(a.req, a.res, person(), undefined);
    hub.open(b.req, b.res, person(), undefined);
    hub.open(other.req, other.res, person({ userId: 'u-2' }), undefined);
    await settle();

    add(7);
    hub.notify({ userId: 'u-1', itemId: id(7) });
    hub.notify({ userId: 'u-1', itemId: id(7) });
    await settle();

    for (const c of [a, b]) {
      expect(c.events().slice(1)).toEqual([
        { id: id(7), event: 'notification', data: view(7) },
        { id: undefined, event: 'unread-count', data: { count: 1, bySystem: {} } },
      ]);
    }
    expect(other.events()).toHaveLength(1);
    // One read for both streams of the same scope.
    expect(service.item).toHaveBeenCalledTimes(2);
  });

  it("does not push to a portal's stream what another system sent", async () => {
    const { service, add } = fakeService();
    const hub = inboxStreams({ service, config: CONFIG, logger });
    const portal = fakeConnection();
    hub.open(
      portal.req,
      portal.res,
      person({ portal: { systemId: 's-saude', systemName: 'saude' } }),
      undefined,
    );
    await settle();

    add(8, 'u-1', 's-govpay');
    hub.notify({ userId: 'u-1', itemId: id(8) });
    await settle();

    expect(portal.events().map((e) => e.event)).toEqual(['unread-count']);
  });

  it('writes a comment heartbeat every heartbeatMs', async () => {
    const { service } = fakeService();
    const hub = inboxStreams({ service, config: CONFIG, logger });
    const c = fakeConnection();
    hub.open(c.req, c.res, person(), undefined);
    await settle();

    jest.advanceTimersByTime(CONFIG.heartbeatMs * 3);

    expect(c.chunks.filter((chunk) => chunk === ': heartbeat\n\n')).toHaveLength(3);
  });

  it('ends the stream when the credential expires', async () => {
    const { service } = fakeService();
    const hub = inboxStreams({ service, config: CONFIG, logger });
    const c = fakeConnection();
    hub.open(c.req, c.res, person({ expiresAt: new Date('2026-12-16T10:05:00Z') }), undefined);
    await settle();

    jest.advanceTimersByTime(5 * 60_000 - 1);
    expect(c.res.writableEnded).toBe(false);
    jest.advanceTimersByTime(1);
    expect(c.res.writableEnded).toBe(true);
    expect(hub.stats().open).toBe(0);
    // No more heartbeats after the end.
    const written = c.chunks.length;
    jest.advanceTimersByTime(CONFIG.heartbeatMs * 2);
    expect(c.chunks).toHaveLength(written);
  });

  it('ends at once a stream whose credential has already expired', () => {
    const { service } = fakeService();
    const hub = inboxStreams({ service, config: CONFIG, logger });
    const c = fakeConnection();

    hub.open(c.req, c.res, person({ expiresAt: new Date('2026-12-16T09:59:59Z') }), undefined);

    expect(c.res.writableEnded).toBe(true);
    expect(hub.stats().open).toBe(0);
  });

  it('ends a session stream once the session is gone', async () => {
    const { service } = fakeService();
    let live = true;
    const hub = inboxStreams({
      service,
      config: { ...CONFIG, sessionCheckMs: 60_000 },
      logger,
      sessionLive: () => Promise.resolve(live),
    });
    const c = fakeConnection();
    hub.open(c.req, c.res, person({ sessionKey: 'session-key' }), undefined);
    await settle();

    jest.advanceTimersByTime(60_000);
    await settle();
    expect(c.res.writableEnded).toBe(false);

    live = false;
    jest.advanceTimersByTime(60_000);
    await settle();
    expect(c.res.writableEnded).toBe(true);
  });

  it('closes the oldest stream past maxPerUser', async () => {
    const { service } = fakeService();
    const hub = inboxStreams({ service, config: CONFIG, logger });
    const [first, second, third] = [fakeConnection(), fakeConnection(), fakeConnection()];
    hub.open(first.req, first.res, person(), undefined);
    hub.open(second.req, second.res, person(), undefined);
    hub.open(third.req, third.res, person(), undefined);
    await settle();

    expect([first, second, third].map((c) => c.res.writableEnded)).toEqual([true, false, false]);
    expect(hub.stats().open).toBe(2);
  });

  it('forgets a stream when the client goes away', async () => {
    const { service } = fakeService();
    const hub = inboxStreams({ service, config: CONFIG, logger });
    const c = fakeConnection();
    hub.open(c.req, c.res, person(), undefined);
    await settle();

    c.hangUp();

    expect(hub.stats().open).toBe(0);
  });

  it('catches up from the last item sent after the listener reconnects', async () => {
    const { service, add } = fakeService();
    add(1);
    const hub = inboxStreams({ service, config: CONFIG, logger });
    const c = fakeConnection();
    hub.open(c.req, c.res, person(), undefined);
    await settle();

    // Stored while the notices were lost.
    add(2);
    add(3);
    hub.resync();
    await settle();

    expect(c.events().map((e) => [e.event, e.id])).toEqual([
      ['unread-count', undefined],
      ['notification', id(2)],
      ['notification', id(3)],
      ['unread-count', undefined],
    ]);
  });

  it('drops a client that does not read', async () => {
    const { service, add } = fakeService();
    const hub = inboxStreams({ service, config: CONFIG, logger });
    const c = fakeConnection();
    hub.open(c.req, c.res, person(), undefined);
    await settle();

    c.res.writableLength = MAX_BUFFERED_BYTES + 1;
    add(9);
    hub.notify({ userId: 'u-1', itemId: id(9) });
    await settle();

    expect(c.res.destroyed).toBe(true);
    expect(hub.stats().open).toBe(0);
  });

  it('ends the stream when reading fails, so the client resumes', async () => {
    const { service } = fakeService();
    service.unreadCount.mockRejectedValueOnce(new Error('database down'));
    const hub = inboxStreams({ service, config: CONFIG, logger });
    const c = fakeConnection();

    hub.open(c.req, c.res, person(), undefined);
    await settle();

    expect(c.res.writableEnded).toBe(true);
  });

  it('closeAll ends every stream, and those opened afterwards', async () => {
    const { service } = fakeService();
    const hub = inboxStreams({ service, config: CONFIG, logger });
    const a = fakeConnection();
    hub.open(a.req, a.res, person(), undefined);
    await settle();

    hub.closeAll();
    const late = fakeConnection();
    hub.open(late.req, late.res, person({ userId: 'u-3' }), undefined);

    expect(a.res.writableEnded).toBe(true);
    expect(late.res.writableEnded).toBe(true);
    expect(hub.stats().open).toBe(0);
  });
});

describe('parseInboxNotice', () => {
  it('reads {userId, itemId}', () => {
    expect(
      parseInboxNotice(JSON.stringify({ userId: 'u-1', itemId: id(1).toUpperCase() })),
    ).toEqual({
      userId: 'u-1',
      itemId: id(1),
    });
  });

  it.each([
    undefined,
    '',
    'not json',
    'null',
    '"text"',
    JSON.stringify({ userId: 'u-1' }),
    JSON.stringify({ userId: '', itemId: id(1) }),
    JSON.stringify({ userId: 'u-1', itemId: 'item-1' }),
    JSON.stringify({ userId: 7, itemId: id(1) }),
  ])('ignores %p', (payload) => {
    expect(parseInboxNotice(payload)).toBeNull();
  });
});
