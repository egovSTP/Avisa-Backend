/**
 * The API instance's one LISTEN connection on avisa_inbox (T6.4): every NOTIFY the inapp
 * handler sends, on whichever worker, reaches every API instance, which pushes it to the
 * streams open on it (stream.ts). No Redis, no hosted queue: PostgreSQL itself.
 *
 * A dedicated connection, outside the pool (a pooled one would be handed to others and
 * LISTEN would be lost). It is checked every keepAliveMs; when it breaks it is opened
 * again with a growing delay (1 s up to 30 s), and onConnected runs each time it is back
 * so the streams catch up on what they missed meanwhile.
 *
 * A notice is only a hint: {userId, itemId}. The stream reads the item again within its
 * own principal's scope, so a NOTIFY from anyone else on the database could at most make
 * a person's stream show their own item. A malformed one is ignored.
 */
import pg from 'pg';
import type { Logger } from '../../logging/logger.js';
import { INBOX_NOTIFY_CHANNEL, type InboxNotice } from './events.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface InboxListenerDeps {
  databaseUrl: string;
  /** Shown in pg_stat_activity. */
  applicationName: string;
  logger: Logger;
  onNotice: (notice: InboxNotice) => void;
  /** Runs every time LISTEN is in place, the first time included. */
  onConnected: () => void;
  /** Default 30 s. */
  keepAliveMs?: number;
  /** First reconnection delay, doubled up to maxReconnectMs. Default 1 s. */
  minReconnectMs?: number;
  /** Default 30 s. */
  maxReconnectMs?: number;
}

export interface InboxListener {
  start(): void;
  stop(): Promise<void>;
  isConnected(): boolean;
}

export function parseInboxNotice(payload: string | undefined): InboxNotice | null {
  if (payload === undefined) return null;
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { userId, itemId } = value as Record<string, unknown>;
  if (typeof userId !== 'string' || userId === '' || userId.length > 255) return null;
  if (typeof itemId !== 'string' || !UUID.test(itemId)) return null;
  return { userId, itemId: itemId.toLowerCase() };
}

export function inboxListener(deps: InboxListenerDeps): InboxListener {
  const { logger } = deps;
  const keepAliveMs = deps.keepAliveMs ?? 30_000;
  const minReconnectMs = deps.minReconnectMs ?? 1_000;
  const maxReconnectMs = deps.maxReconnectMs ?? 30_000;

  let stopped = true;
  /** Read through a function: stop() changes it across an await. */
  const isStopped = (): boolean => stopped;
  let current: pg.Client | undefined;
  let connected = false;
  let delay = minReconnectMs;
  let reconnect: NodeJS.Timeout | undefined;
  let ping: NodeJS.Timeout | undefined;
  /** The connection attempt in progress, so stop() can wait for it. */
  let connecting: Promise<void> | undefined;
  const failed = new WeakSet<pg.Client>();

  function fail(client: pg.Client, error: unknown): void {
    if (failed.has(client)) return;
    failed.add(client);
    if (current === client) {
      current = undefined;
      connected = false;
      clearInterval(ping);
    }
    client.end().catch(() => undefined);
    if (stopped) return;
    logger.warn('inbox listener lost its database connection; reconnecting', {
      error,
      inMs: delay,
    });
    reconnect = setTimeout(() => {
      connecting = connect();
    }, delay);
    delay = Math.min(delay * 2, maxReconnectMs);
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    const client = new pg.Client({
      connectionString: deps.databaseUrl,
      application_name: deps.applicationName,
      keepAlive: true,
      connectionTimeoutMillis: 5_000,
    });
    client.on('error', (error) => {
      fail(client, error);
    });
    client.on('end', () => {
      fail(client, new Error('connection ended'));
    });
    client.on('notification', (message) => {
      if (message.channel !== INBOX_NOTIFY_CHANNEL) return;
      const notice = parseInboxNotice(message.payload);
      if (notice === null) {
        logger.warn('malformed inbox notice ignored');
        return;
      }
      deps.onNotice(notice);
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${INBOX_NOTIFY_CHANNEL}`);
    } catch (error) {
      fail(client, error);
      return;
    }
    // stop() may have run while connecting.
    if (isStopped() || failed.has(client)) {
      failed.add(client);
      await client.end().catch(() => undefined);
      return;
    }
    current = client;
    connected = true;
    delay = minReconnectMs;
    ping = setInterval(() => {
      client.query('SELECT 1').catch((error: unknown) => {
        fail(client, error);
      });
    }, keepAliveMs);
    ping.unref();
    logger.info('listening for inbox notices', { channel: INBOX_NOTIFY_CHANNEL });
    deps.onConnected();
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      connecting = connect();
    },
    async stop() {
      stopped = true;
      clearTimeout(reconnect);
      clearInterval(ping);
      await connecting;
      const client = current;
      current = undefined;
      connected = false;
      if (client !== undefined) {
        failed.add(client);
        await client.end().catch(() => undefined);
      }
    },
    isConnected() {
      return connected;
    },
  };
}
