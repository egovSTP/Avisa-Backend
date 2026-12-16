/**
 * Real time for the inbox (T6.4): GET /me/notifications/stream, Server-Sent Events.
 *
 * One hub per API instance holds the streams open on it. New items reach it as notices
 * {userId, itemId} (listener.ts: PostgreSQL LISTEN on avisa_inbox, which the inapp
 * handler NOTIFYs in the item's transaction). The notice only says which person to look
 * at: the item is read again, scoped to each stream's own principal (the person, and a
 * State portal's system), so a notice can never show anyone something that is not theirs.
 *
 * On the wire:
 *   retry: <ms>                      once, at the start
 *   id: <item id>                    event "notification": the item, as in GET
 *   event: notification              /me/notifications (InboxItem)
 *   data: {...}
 *   event: unread-count              {count, bySystem}, after the resume and after every
 *   data: {...}                      notification; no id, so Last-Event-ID stays the item's
 *   : heartbeat                      a comment every heartbeatMs, below every idle timeout
 *                                    on the way (nginx, the PDI)
 *
 * Each stream runs its work one task at a time (a promise chain): the resume, live
 * notices and catch-ups never interleave on the wire. Items already sent on this stream
 * are not sent again.
 *
 * Resume: the event id is the item id. A client that reconnects with Last-Event-ID gets
 * the items after it (the newest resumeLimit of them, oldest first), then the live ones.
 * The listener may lose its connection; once it is back, every stream catches up from
 * the last item it sent (resync).
 *
 * A stream ends:
 *   - when the principal's credential expires (expiresAt: the portal token's exp, the
 *     session's idle or absolute deadline): the client reconnects with a fresh one, or
 *     gets 401. The open stream does not count as activity on the session;
 *   - when the session is gone (logout, back-channel logout), checked every
 *     sessionCheckMs;
 *   - when the same person opens more than maxPerUser on this instance (the oldest);
 *   - when the client is too slow to read (more than MAX_BUFFERED_BYTES waiting);
 *   - when the instance shuts down (closeAll), so the client reconnects to another one.
 *
 * Logs never carry the person's id or any content.
 */
import type { Request, Response } from 'express';
import type { UserPrincipal } from '../../auth/principal.js';
import type { Logger } from '../../logging/logger.js';
import type { InboxNotice } from './events.js';
import type { InboxItemView } from './schemas.js';
import type { MeInboxService, UnreadCount } from './service.js';

export const STREAM_EVENTS = ['notification', 'unread-count'] as const;
export type StreamEvent = (typeof STREAM_EVENTS)[number];

/** A client that leaves this much unread is dropped; it resumes when it reconnects. */
export const MAX_BUFFERED_BYTES = 256 * 1024;
/** setTimeout's limit; a later expiry re-arms the timer. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Items remembered per stream to avoid sending one twice. */
const SENT_MEMORY = 1_000;

export interface InboxStreamConfig {
  /** Comment heartbeat (INBOX_STREAM_HEARTBEAT_SECONDS). */
  heartbeatMs: number;
  /** Open streams per person on this instance (INBOX_STREAM_MAX_PER_USER). */
  maxPerUser: number;
  /** Items sent on reconnect (INBOX_STREAM_RESUME_LIMIT). */
  resumeLimit: number;
  /** The client's reconnection delay (SSE retry). Default 3 s. */
  retryMs?: number;
  /** How often a session stream checks that its session still exists. Default 60 s. */
  sessionCheckMs?: number;
}

export interface InboxStreamDeps {
  service: Pick<MeInboxService, 'item' | 'after' | 'newestId' | 'unreadCount'>;
  config: InboxStreamConfig;
  logger: Logger;
  /** False once the session (by its key) has ended. Without it, sessions are not checked. */
  sessionLive?: (sessionKey: string) => Promise<boolean>;
  /** For tests. */
  now?: () => number;
}

export interface InboxStreamStats {
  open: number;
  /** Events written since the process started. */
  pushed: Record<StreamEvent, number>;
}

export interface InboxStreams {
  /**
   * Starts the event stream on res for the person. lastEventId is the Last-Event-ID
   * header, already checked to be a UUID.
   */
  open(req: Request, res: Response, user: UserPrincipal, lastEventId: string | undefined): void;
  /** A new item for notice.userId: pushed to that person's streams here. */
  notify(notice: InboxNotice): void;
  /** Notices may have been missed (the listener reconnected): every stream catches up. */
  resync(): void;
  /** Ends every stream, and any opened from now on at once (shutdown). */
  closeAll(): void;
  stats(): InboxStreamStats;
}

type CloseReason =
  'client' | 'expired' | 'session-ended' | 'replaced' | 'slow-client' | 'error' | 'shutdown';

interface Stream {
  user: UserPrincipal;
  /** Person and portal system: streams with the same scope see the same items. */
  scope: string;
  res: Response;
  /** The last item this stream is up to; null until the resume has run. */
  cursor: string | null;
  sent: Set<string>;
  chain: Promise<void>;
  closed: boolean;
  openedAt: number;
  timers: NodeJS.Timeout[];
}

function scopeKey(user: UserPrincipal): string {
  return `${user.userId}\u0000${user.portal?.systemId ?? ''}`;
}

export function inboxStreams(deps: InboxStreamDeps): InboxStreams {
  const { service, config, logger } = deps;
  const now = deps.now ?? Date.now;
  const retryMs = config.retryMs ?? 3_000;
  const sessionCheckMs = config.sessionCheckMs ?? 60_000;
  const byUser = new Map<string, Set<Stream>>();
  const pushed: Record<StreamEvent, number> = { notification: 0, 'unread-count': 0 };
  let open = 0;
  let shuttingDown = false;

  function close(stream: Stream, reason: CloseReason): void {
    if (stream.closed) return;
    stream.closed = true;
    for (const timer of stream.timers) clearTimeout(timer);
    const mine = byUser.get(stream.user.userId);
    if (mine !== undefined) {
      mine.delete(stream);
      if (mine.size === 0) byUser.delete(stream.user.userId);
    }
    open -= 1;
    if (!stream.res.writableEnded) stream.res.end();
    if (reason === 'slow-client') stream.res.destroy();
    logger.info('inbox stream closed', {
      reason,
      portal: stream.user.portal?.systemName,
      durationMs: now() - stream.openedAt,
    });
  }

  function write(stream: Stream, chunk: string): void {
    if (stream.closed || stream.res.writableEnded) return;
    if (stream.res.writableLength > MAX_BUFFERED_BYTES) {
      close(stream, 'slow-client');
      return;
    }
    stream.res.write(chunk);
  }

  function sendItem(stream: Stream, item: InboxItemView): void {
    if (stream.closed || stream.sent.has(item.id)) return;
    write(stream, `id: ${item.id}\nevent: notification\ndata: ${JSON.stringify(item)}\n\n`);
    pushed.notification += 1;
    stream.sent.add(item.id);
    if (stream.sent.size > SENT_MEMORY) {
      const oldest = stream.sent.values().next().value;
      if (oldest !== undefined) stream.sent.delete(oldest);
    }
    stream.cursor = item.id;
  }

  function sendCount(stream: Stream, count: UnreadCount): void {
    if (stream.closed) return;
    write(stream, `event: unread-count\ndata: ${JSON.stringify(count)}\n\n`);
    pushed['unread-count'] += 1;
  }

  /** Runs task after the stream's earlier ones; a failure ends the stream (it resumes). */
  function enqueue(stream: Stream, task: () => Promise<void>): void {
    stream.chain = stream.chain
      .then(async () => {
        if (!stream.closed) await task();
      })
      .catch((error: unknown) => {
        logger.error('inbox stream failed', { error });
        close(stream, 'error');
      });
  }

  /** The items after the stream's cursor (or Last-Event-ID), then the count. */
  async function catchUp(stream: Stream, from: string | null): Promise<void> {
    const items = from === null ? [] : await service.after(stream.user, from, config.resumeLimit);
    for (const item of items) sendItem(stream, item);
    if (items.length === 0) {
      // Nothing newer, nothing to resume from, or an id that is not this person's (after
      // never finds anything past it): carry on from the newest item there is.
      stream.cursor = (await service.newestId(stream.user)) ?? from;
    }
    sendCount(stream, await service.unreadCount(stream.user));
  }

  function armExpiry(stream: Stream, expiresAt: Date): void {
    const wait = expiresAt.getTime() - now();
    if (wait <= 0) {
      close(stream, 'expired');
      return;
    }
    stream.timers.push(
      setTimeout(
        () => {
          if (wait > MAX_TIMER_MS) armExpiry(stream, expiresAt);
          else close(stream, 'expired');
        },
        Math.min(wait, MAX_TIMER_MS),
      ),
    );
  }

  return {
    open(req, res, user, lastEventId) {
      res.status(200);
      res.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        // Nothing on the way may store, transform (compress) or buffer it.
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();
      req.socket.setNoDelay(true);
      req.socket.setKeepAlive(true);
      req.socket.setTimeout(0);

      const stream: Stream = {
        user,
        scope: scopeKey(user),
        res,
        cursor: null,
        sent: new Set(),
        chain: Promise.resolve(),
        closed: false,
        openedAt: now(),
        timers: [],
      };
      let mine = byUser.get(user.userId);
      if (mine === undefined) {
        mine = new Set();
        byUser.set(user.userId, mine);
      }
      // Sets iterate in insertion order: the first is the oldest.
      for (const old of [...mine]) {
        if (mine.size < config.maxPerUser) break;
        close(old, 'replaced');
      }
      mine.add(stream);
      open += 1;
      res.on('close', () => {
        close(stream, 'client');
      });
      res.on('error', () => {
        close(stream, 'client');
      });

      write(stream, `retry: ${String(retryMs)}\n\n`);
      if (shuttingDown) {
        // A request on a connection kept alive: the client retries on another instance.
        close(stream, 'shutdown');
        return;
      }
      if (user.expiresAt !== undefined) armExpiry(stream, user.expiresAt);
      if (stream.closed) return;

      let lastSessionCheck = now();
      const heartbeat = setInterval(() => {
        write(stream, ': heartbeat\n\n');
        const key = user.sessionKey;
        const sessionLive = deps.sessionLive;
        if (key === undefined || sessionLive === undefined) return;
        if (now() - lastSessionCheck < sessionCheckMs) return;
        lastSessionCheck = now();
        enqueue(stream, async () => {
          if (!(await sessionLive(key))) close(stream, 'session-ended');
        });
      }, config.heartbeatMs);
      stream.timers.push(heartbeat);

      enqueue(stream, () => catchUp(stream, lastEventId ?? null));
    },

    notify(notice) {
      const mine = byUser.get(notice.userId);
      if (mine === undefined) return;
      // One read per scope, shared by the person's streams in it.
      const reads = new Map<string, Promise<{ item: InboxItemView; count: UnreadCount } | null>>();
      for (const stream of mine) {
        let read = reads.get(stream.scope);
        if (read === undefined) {
          read = (async () => {
            const item = await service.item(stream.user, notice.itemId);
            if (item === undefined) return null;
            return { item, count: await service.unreadCount(stream.user) };
          })();
          // Each stream handles the failure in its own chain.
          read.catch(() => undefined);
          reads.set(stream.scope, read);
        }
        const shared = read;
        enqueue(stream, async () => {
          const found = await shared;
          // Not in this stream's scope (another portal's system), or removed already.
          if (found === null || stream.sent.has(found.item.id)) return;
          sendItem(stream, found.item);
          sendCount(stream, found.count);
        });
      }
    },

    resync() {
      for (const mine of byUser.values()) {
        for (const stream of mine) {
          enqueue(stream, () => catchUp(stream, stream.cursor));
        }
      }
    },

    closeAll() {
      shuttingDown = true;
      for (const mine of [...byUser.values()]) {
        for (const stream of [...mine]) close(stream, 'shutdown');
      }
    },

    stats() {
      return { open, pushed: { ...pushed } };
    },
  };
}
