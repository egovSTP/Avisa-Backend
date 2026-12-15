/**
 * The retention purge (T4.3, docs/data-protection.md): for every notification whose
 * content is due (notification_contents.purge_after, set at creation), nulls the content
 * (variables, rendered texts, subject, HTML) and the diagnostics of its bounces, and
 * replaces its recipient's phone and e-mail with their masked forms and keyed hashes
 * (recipient-hash.ts). The delivery record stays.
 *
 * In batches, one transaction each: retention_purge_due() locks a batch (SKIP LOCKED), the
 * hashes are computed here (the key never reaches PostgreSQL), and retention_purge_apply()
 * writes them (migration 20261220120000_retention_purge). A run stops when nothing is
 * due, when it is told to stop, or after maxRunMs; whatever it did is committed, and the
 * next run carries on from there. A row already purged is never due again, so running it
 * twice changes nothing.
 *
 * Logs counts only: never an id list, a recipient or content.
 */
import type pg from 'pg';
import { withTransaction } from '../../db/transaction.js';
import type { Logger } from '../../logging/logger.js';
import { recipientHash, type RecipientHashKey } from './recipient-hash.js';

/** Stops starting new batches after this long: below the job's expiry (one hour). */
export const DEFAULT_MAX_RUN_MS = 50 * 60_000;

export interface RetentionPurgeDeps {
  pool: pg.Pool;
  key: RecipientHashKey;
  logger: Logger;
  /** Notifications per transaction. */
  batchSize: number;
  maxRunMs?: number;
}

export interface PurgeResult {
  notifications: number;
  bounces: number;
  batches: number;
  /** False when the run stopped (told to, or out of time) with content possibly still due. */
  complete: boolean;
}

export interface RetentionPurge {
  run(signal?: AbortSignal): Promise<PurgeResult>;
}

interface DueRow {
  notification_id: string;
  recipient_phone: string | null;
  recipient_email: string | null;
}

interface AppliedRow {
  purged_notifications: number;
  purged_bounces: number;
}

export function retentionPurge(deps: RetentionPurgeDeps): RetentionPurge {
  const { pool, key, logger, batchSize } = deps;
  const maxRunMs = deps.maxRunMs ?? DEFAULT_MAX_RUN_MS;
  const hash = (value: string | null): string | null =>
    value === null ? null : recipientHash(key, value);

  /** One batch in one transaction: how many were due, and what was purged. */
  function purgeBatch(): Promise<{ due: number; notifications: number; bounces: number }> {
    return withTransaction(pool, async (client) => {
      const due = await client.query<DueRow>(
        'SELECT notification_id, recipient_phone, recipient_email FROM retention_purge_due($1)',
        [batchSize],
      );
      if (due.rows.length === 0) return { due: 0, notifications: 0, bounces: 0 };
      const applied = await client.query<AppliedRow>(
        `SELECT purged_notifications, purged_bounces
           FROM retention_purge_apply($1::uuid[], $2::text[], $3::text[])`,
        [
          due.rows.map((row) => row.notification_id),
          due.rows.map((row) => hash(row.recipient_phone)),
          due.rows.map((row) => hash(row.recipient_email)),
        ],
      );
      const row = applied.rows[0];
      return {
        due: due.rows.length,
        notifications: row?.purged_notifications ?? 0,
        bounces: row?.purged_bounces ?? 0,
      };
    });
  }

  return {
    async run(signal) {
      const started = Date.now();
      const result: PurgeResult = { notifications: 0, bounces: 0, batches: 0, complete: false };
      for (;;) {
        if (signal?.aborted === true || Date.now() - started >= maxRunMs) break;
        const batch = await purgeBatch();
        if (batch.due > 0) result.batches += 1;
        result.notifications += batch.notifications;
        result.bounces += batch.bounces;
        if (batch.due < batchSize) {
          result.complete = true;
          break;
        }
      }
      const fields = { ...result, durationMs: Date.now() - started };
      if (result.complete) {
        logger.info('retention purge finished', fields);
      } else {
        logger.warn('retention purge stopped before the end; the next run carries on', fields);
      }
      return result;
    },
  };
}
