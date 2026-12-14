/**
 * The bounces mailbox over IMAP (T3.3), with imapflow: what the bounce job reads. Each
 * message is handed to the job and then moved, by the job's answer, to the processed or
 * the ignored folder: never deleted, and never left behind once handled. A message whose
 * handling fails stays where it is, for the next run, and the run stops there (the cause,
 * a database outage say, would fail the rest too).
 *
 * The folders are created when missing; imapflow adds the server's namespace prefix
 * (e.g. INBOX. on some Dovecot set-ups), so the names are given without it.
 * Moving uses MOVE (RFC 6851), or COPY then expunge of the original where the server
 * lacks it: the message exists in the destination either way.
 *
 * TLS always (port 993), certificates checked unless BOUNCE_IMAP_TLS_ALLOW_UNTRUSTED
 * (local tests only). imapflow's own logging is off: it could print the login.
 */
import { ImapFlow } from 'imapflow';
import type { BounceConfig } from '../../config/bounces.js';

export interface MailboxMessage {
  uid: number;
  source: Buffer;
  /** When the server received it (IMAP INTERNALDATE). */
  arrivedAt: Date;
}

export type MailboxDisposition = 'processed' | 'ignored';

export interface DrainResult {
  processed: number;
  ignored: number;
  /** Messages left in the mailbox because handling one failed (the run stopped there). */
  failed: number;
  /** Messages still waiting after this run. */
  remaining: number;
  /** Why the run stopped early, if it did. */
  error?: unknown;
}

export interface BounceMailbox {
  drain(handle: (message: MailboxMessage) => Promise<MailboxDisposition>): Promise<DrainResult>;
}

export type MailboxSettings = Pick<
  BounceConfig,
  | 'host'
  | 'port'
  | 'user'
  | 'password'
  | 'mailbox'
  | 'processedFolder'
  | 'ignoredFolder'
  | 'batchSize'
  | 'tlsCa'
  | 'tlsAllowUntrusted'
  | 'connectTimeoutMs'
>;

async function ensureFolder(client: ImapFlow, name: string): Promise<void> {
  try {
    await client.mailboxCreate(name);
  } catch (error) {
    // A server that answers NO without ALREADYEXISTS for an existing folder.
    const folders = await client.list();
    const exists = folders.some(
      (f) => f.path === name || f.name === name || f.path.endsWith(`${f.delimiter}${name}`),
    );
    if (!exists) throw error;
  }
}

export function imapBounceMailbox(settings: MailboxSettings): BounceMailbox {
  return {
    async drain(handle) {
      const client = new ImapFlow({
        host: settings.host,
        port: settings.port,
        secure: true,
        auth: { user: settings.user, pass: settings.password },
        logger: false,
        disableAutoIdle: true,
        connectionTimeout: settings.connectTimeoutMs,
        greetingTimeout: settings.connectTimeoutMs,
        socketTimeout: 5 * 60_000,
        tls: {
          rejectUnauthorized: !settings.tlsAllowUntrusted,
          ...(settings.tlsCa === undefined ? {} : { ca: settings.tlsCa }),
        },
      });
      client.on('error', () => {
        // Surfaced by the command that fails; without a listener it would crash the process.
      });
      const result: DrainResult = { processed: 0, ignored: 0, failed: 0, remaining: 0 };
      await client.connect();
      try {
        await ensureFolder(client, settings.processedFolder);
        await ensureFolder(client, settings.ignoredFolder);
        const lock = await client.getMailboxLock(settings.mailbox);
        try {
          const found = await client.search({ all: true }, { uid: true });
          const uids = (Array.isArray(found) ? found : []).sort((a, b) => a - b);
          const batch = uids.slice(0, settings.batchSize);
          result.remaining = uids.length - batch.length;
          for (const uid of batch) {
            const message = await client.fetchOne(
              String(uid),
              { source: true, internalDate: true },
              { uid: true },
            );
            if (!message || message.source === undefined) continue;
            const internal = message.internalDate;
            let disposition: MailboxDisposition;
            try {
              disposition = await handle({
                uid,
                source: message.source,
                arrivedAt: internal instanceof Date ? internal : new Date(internal ?? Date.now()),
              });
            } catch (error) {
              result.failed = 1;
              result.remaining += batch.length - batch.indexOf(uid);
              result.error = error;
              break;
            }
            await client.messageMove(
              String(uid),
              disposition === 'processed' ? settings.processedFolder : settings.ignoredFolder,
              { uid: true },
            );
            result[disposition] += 1;
          }
        } finally {
          lock.release();
        }
      } finally {
        await client.logout().catch(() => {
          client.close();
        });
      }
      return result;
    },
  };
}
