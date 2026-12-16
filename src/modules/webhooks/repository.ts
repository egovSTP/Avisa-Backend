/**
 * What the webhook dispatcher reads and writes (T1.6). Plain SQL, like the delivery
 * workers, until the Prisma client arrives.
 *
 * A notification's dispatches are sent one at a time, in the order of their delivery
 * events (ADR 0005). The invariant: while a notification has pending dispatches, exactly
 * one of them, the oldest, has a queue job. Recording a dispatch and finishing one both
 * take the notification's advisory lock, so they never decide on stale information.
 */
import type pg from 'pg';
import type { DeliveryChannel } from '../../queue/delivery-queue.js';
import type { DeliveryStatus } from '../notifications/schemas.js';

/** PostgreSQL: lock_not_available, raised by FOR UPDATE NOWAIT. */
export const PG_LOCK_NOT_AVAILABLE = '55P03';

/** First key of the two-key advisory lock: "webhook chain of a notification". */
const CHAIN_LOCK_NAMESPACE = 1_163_022_406;

export type WebhookStatus = 'pending' | 'succeeded' | 'failed';

export interface LockedDispatch {
  dispatchId: string;
  notificationId: string;
  systemId: string;
  url: string;
  status: WebhookStatus;
  /** HTTP calls already made. */
  attempts: number;
  createdAt: Date;
  reference: string | null;
  channel: DeliveryChannel;
  previousStatus: DeliveryStatus | null;
  newStatus: DeliveryStatus;
  occurredAt: Date;
  /** The delivery event's detail when it is a failure: the error code. */
  errorCode: string | null;
  smsParts: number | null;
}

export interface EncryptedSecret {
  prefix: string;
  encrypted: Buffer;
}

export interface AttemptRecord {
  dispatchId: string;
  attempt: number;
  startedAt: Date;
  durationMs: number;
  responseStatus: number | null;
  error: string | null;
}

export interface DispatchUpdate {
  status: WebhookStatus;
  attempts: number;
  lastResponseStatus: number | null;
  lastError: string | null;
  lastAttemptAt: Date | null;
}

export interface WebhookRepository {
  /** The notification's callback URL, else its system's webhook URL; null if neither. */
  webhookUrlFor(client: pg.PoolClient, notificationId: string): Promise<string | null>;
  /** Serialises everything that decides which dispatch of a notification is queued. */
  lockChain(client: pg.PoolClient, notificationId: string): Promise<void>;
  insertDispatch(
    client: pg.PoolClient,
    dispatch: { deliveryEventId: string; notificationId: string; url: string },
  ): Promise<string>;
  /** The oldest pending dispatch of the notification other than `except`, if any. */
  oldestPending(
    client: pg.PoolClient,
    notificationId: string,
    except: string,
  ): Promise<string | null>;
  /**
   * Locks the dispatch for this transaction and loads what the call needs. With nowait,
   * throws lock_not_available (55P03) at once if another worker holds it. Null if missing.
   */
  lock(client: pg.PoolClient, dispatchId: string, nowait: boolean): Promise<LockedDispatch | null>;
  /** Secrets that still sign, newest first. */
  signingSecrets(client: pg.PoolClient, systemId: string): Promise<EncryptedSecret[]>;
  recordAttempt(client: pg.PoolClient, attempt: AttemptRecord): Promise<void>;
  update(client: pg.PoolClient, dispatchId: string, update: DispatchUpdate): Promise<void>;
}

interface LockedRow {
  id: string;
  notification_id: string;
  system_id: string;
  url: string;
  status: WebhookStatus;
  attempts: number;
  created_at: Date;
  reference: string | null;
  channel: DeliveryChannel;
  from_status: DeliveryStatus | null;
  to_status: DeliveryStatus;
  occurred_at: Date;
  detail: string | null;
  sms_parts: number | null;
}

export function pgWebhookRepository(): WebhookRepository {
  return {
    async webhookUrlFor(client, notificationId) {
      const { rows } = await client.query<{ url: string | null }>(
        // A send from the dashboard (T9.1), a test send (T4.1) included, is not the
        // system's request: the system gets no webhook for it.
        `SELECT CASE WHEN n.origin = 'dashboard' THEN NULL
                     ELSE COALESCE(n.callback_url, s.webhook_url) END AS url
           FROM notifications n JOIN systems s ON s.id = n.system_id
          WHERE n.id = $1`,
        [notificationId],
      );
      return rows[0]?.url ?? null;
    },

    async lockChain(client, notificationId) {
      await client.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [
        CHAIN_LOCK_NAMESPACE,
        notificationId,
      ]);
    },

    async insertDispatch(client, dispatch) {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO webhook_dispatches (delivery_event_id, notification_id, url, next_attempt_at)
         VALUES ($1, $2, $3, now())
         RETURNING id`,
        [dispatch.deliveryEventId, dispatch.notificationId, dispatch.url],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('INSERT INTO webhook_dispatches returned no row');
      return row.id;
    },

    async oldestPending(client, notificationId, except) {
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM webhook_dispatches
          WHERE notification_id = $1 AND status = 'pending' AND id <> $2
          ORDER BY delivery_event_id
          LIMIT 1`,
        [notificationId, except],
      );
      return rows[0]?.id ?? null;
    },

    async lock(client, dispatchId, nowait) {
      const { rows } = await client.query<LockedRow>(
        `SELECT w.id, w.notification_id, n.system_id, w.url, w.status, w.attempts, w.created_at,
                n.reference, d.channel, e.from_status, e.to_status, e.occurred_at, e.detail,
                d.sms_parts
           FROM webhook_dispatches w
           JOIN delivery_events e ON e.id = w.delivery_event_id
           JOIN deliveries d ON d.id = e.delivery_id
           JOIN notifications n ON n.id = w.notification_id
          WHERE w.id = $1
            FOR UPDATE OF w ${nowait ? 'NOWAIT' : ''}`,
        [dispatchId],
      );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        dispatchId: row.id,
        notificationId: row.notification_id,
        systemId: row.system_id,
        url: row.url,
        status: row.status,
        attempts: row.attempts,
        createdAt: row.created_at,
        reference: row.reference,
        channel: row.channel,
        previousStatus: row.from_status,
        newStatus: row.to_status,
        occurredAt: row.occurred_at,
        errorCode: row.to_status === 'failed' ? row.detail : null,
        smsParts: row.sms_parts,
      };
    },

    async signingSecrets(client, systemId) {
      const { rows } = await client.query<EncryptedSecret>(
        `SELECT prefix, encrypted FROM system_webhook_secrets
          WHERE system_id = $1 AND (expires_at IS NULL OR expires_at > now())
          ORDER BY created_at DESC, id DESC`,
        [systemId],
      );
      return rows;
    },

    async recordAttempt(client, attempt) {
      await client.query(
        `INSERT INTO webhook_attempts
           (dispatch_id, attempt, started_at, duration_ms, response_status, error)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          attempt.dispatchId,
          attempt.attempt,
          attempt.startedAt,
          attempt.durationMs,
          attempt.responseStatus,
          attempt.error,
        ],
      );
    },

    async update(client, dispatchId, update) {
      await client.query(
        `UPDATE webhook_dispatches
            SET status = $2::webhook_status, attempts = $3, last_response_status = $4,
                last_error = $5, last_attempt_at = COALESCE($6, last_attempt_at),
                next_attempt_at = NULL, updated_at = now()
          WHERE id = $1`,
        [
          dispatchId,
          update.status,
          update.attempts,
          update.lastResponseStatus,
          update.lastError,
          update.lastAttemptAt,
        ],
      );
    },
  };
}
