/**
 * The hourly e-mail rate gate (T3.2): a sliding-window counter in PostgreSQL, shared by
 * every worker instance.
 *
 * Each e-mail send takes one slot (a row in email_send_slots) before its job is fetched.
 * A reservation runs in one transaction under an advisory lock per bucket, so the
 * reservations of every instance are serialised: count the slots of the last hour, fetch
 * at most one job if the budget allows it, and record its slot. pg-boss activates the job
 * with the same client, so the job and its slot commit or roll back together, and a job is
 * never fetched while the window is full.
 *
 * A job whose slot cannot be recorded (its delivery does not exist, its delivery id is not a
 * UUID) would otherwise roll back to the top of the queue and be fetched again by every
 * reservation, stopping all e-mail. Such a job is failed (INVALID_JOB) in the same
 * transaction, so pg-boss retries it with the queue's back-off and then dead-letters it.
 *
 * Every time decision uses the database clock (clock_timestamp()), never this process's.
 */
import type pg from 'pg';
import type { JobWithMetadata, PgBoss, QueueStats } from 'pg-boss';
import { withTransaction } from '../../db/transaction.js';
import type { Logger } from '../../logging/logger.js';
import { DELIVERY_QUEUES, type DeliveryJob } from '../../queue/delivery-queue.js';
import { EMAIL_RATE_BUCKET, HIGH_PRIORITY, type EmailRateBudget } from './rate-budget.js';

/** First key of the two-key advisory lock: "e-mail rate bucket". Webhooks use 1163022406. */
export const EMAIL_RATE_LOCK_NAMESPACE = 1_163_022_407;

/** The error code a job gets when its slot cannot be recorded. */
export const INVALID_JOB = 'INVALID_JOB';

/**
 * SQLSTATE classes that say the job's data is wrong (22 data exception, 23 integrity
 * constraint violation), not that the database is unavailable: only these fail the job.
 */
function isBadJobData(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('22') || code.startsWith('23'));
}

export type Reservation =
  /** A job to process now; its slot is taken. */
  | { kind: 'job'; job: JobWithMetadata<DeliveryJob>; slotId: string }
  /** The window is full, or the bucket is cooling down: nothing can go before `until`. */
  | { kind: 'wait'; until: Date }
  /** A slot was free, but no job was ready. */
  | { kind: 'idle' };

export interface EmailRateStatus {
  /** Slots taken in the last hour. */
  used: number;
  effective: number;
  normalCap: number;
  /**
   * 0 while a slot is free and no cooldown runs; otherwise the longer of the wait for the
   * oldest slot to leave a full window and the rest of the cooldown.
   */
  secondsToNextSlot: number;
  coolingDownUntil: Date | null;
  /** Ready deliver-email jobs, as pg-boss last counted them (refreshed about once a minute). */
  waiting: number;
}

export interface EmailRateGate {
  reserve(): Promise<Reservation>;
  /** Gives a slot back: its send never reached the provider. */
  release(slotId: string): Promise<void>;
  /** Sets cooldown_until = max(current, now + minutes); returns the end in force. */
  cooldown(minutes: number): Promise<Date>;
  status(): Promise<EmailRateStatus>;
}

export interface EmailRateGateDeps {
  pool: pg.Pool;
  boss: PgBoss;
  budget: EmailRateBudget;
  logger: Logger;
  bucket?: string;
}

export function emailRateGate(deps: EmailRateGateDeps): EmailRateGate {
  const { pool, boss, budget, logger } = deps;
  const bucket = deps.bucket ?? EMAIL_RATE_BUCKET;
  const queue = DELIVERY_QUEUES.email;

  async function reserveIn(client: pg.PoolClient): Promise<Reservation> {
    await client.query('SELECT pg_advisory_xact_lock($1::int, hashtext($2))', [
      EMAIL_RATE_LOCK_NAMESPACE,
      bucket,
    ]);

    const cooling = await client.query<{ until: Date }>(
      `SELECT cooldown_until AS until FROM email_rate_buckets
        WHERE bucket = $1 AND cooldown_until > clock_timestamp()`,
      [bucket],
    );
    const coolingUntil = cooling.rows[0]?.until;
    if (coolingUntil !== undefined) return { kind: 'wait', until: coolingUntil };

    await client.query(
      `DELETE FROM email_send_slots
        WHERE bucket = $1 AND taken_at <= clock_timestamp() - interval '1 hour'`,
      [bucket],
    );
    const window = await client.query<{ used: number; free_at: Date | null }>(
      `SELECT count(*)::int AS used, min(taken_at) + interval '1 hour' AS free_at
         FROM email_send_slots WHERE bucket = $1`,
      [bucket],
    );
    const used = window.rows[0]?.used ?? 0;
    const freeAt = window.rows[0]?.free_at ?? null;
    if (used >= budget.effective && freeAt !== null) return { kind: 'wait', until: freeAt };

    const db = {
      executeSql: (text: string, values?: unknown[]) => client.query(text, values),
    };
    const [job] = await boss.fetch<DeliveryJob>(queue, {
      batchSize: 1,
      includeMetadata: true,
      db,
      ...(used >= budget.normalCap ? { minPriority: HIGH_PRIORITY } : {}),
    });
    if (job === undefined) return { kind: 'idle' };

    // Read defensively: the payload is whatever was sent to the queue.
    const deliveryId = (job.data as Partial<DeliveryJob> | null)?.deliveryId;
    await client.query('SAVEPOINT email_send_slot');
    let slot: pg.QueryResult<{ id: string }>;
    try {
      slot = await client.query<{ id: string }>(
        `INSERT INTO email_send_slots (bucket, delivery_id, job_id) VALUES ($1, $2, $3)
         RETURNING id::text`,
        [bucket, deliveryId ?? null, job.id],
      );
    } catch (error) {
      if (!isBadJobData(error)) throw error;
      await client.query('ROLLBACK TO SAVEPOINT email_send_slot');
      await boss.fail(
        queue,
        { id: job.id, retryCount: job.retryCount },
        { errorCode: INVALID_JOB },
        { db },
      );
      logger.error('an e-mail job cannot take a send slot; failed it', {
        alert: 'email-gate',
        queue,
        jobId: job.id,
        deliveryId: typeof deliveryId === 'string' ? deliveryId : null,
        pgCode: (error as { code: string }).code,
      });
      return { kind: 'idle' };
    }
    const slotId = slot.rows[0]?.id;
    if (slotId === undefined) throw new Error('the e-mail send slot was not recorded');
    return { kind: 'job', job, slotId };
  }

  return {
    reserve: () => withTransaction(pool, reserveIn),

    async release(slotId) {
      await pool.query('DELETE FROM email_send_slots WHERE id = $1 AND bucket = $2', [
        slotId,
        bucket,
      ]);
    },

    async cooldown(minutes) {
      if (!Number.isFinite(minutes) || minutes <= 0) {
        throw new RangeError('the e-mail cooldown must be a positive number of minutes');
      }
      const { rows } = await pool.query<{ until: Date }>(
        `INSERT INTO email_rate_buckets AS b (bucket, cooldown_until)
         VALUES ($1, clock_timestamp() + $2::float8 * interval '1 minute')
         ON CONFLICT (bucket) DO UPDATE
           SET cooldown_until = GREATEST(b.cooldown_until, EXCLUDED.cooldown_until)
         RETURNING cooldown_until AS until`,
        [bucket, minutes],
      );
      const until = rows[0]?.until;
      if (until === undefined) throw new Error('the e-mail cooldown was not recorded');
      return until;
    },

    async status() {
      const [{ rows }, stats] = await Promise.all([
        pool.query<{
          used: number;
          seconds_to_free: number | null;
          cooling_until: Date | null;
          seconds_to_cooled: number | null;
        }>(
          `SELECT count(*)::int AS used,
                  extract(epoch FROM min(taken_at) + interval '1 hour' - clock_timestamp())::float8
                    AS seconds_to_free,
                  (SELECT cooldown_until FROM email_rate_buckets
                    WHERE bucket = $1 AND cooldown_until > clock_timestamp()) AS cooling_until,
                  (SELECT extract(epoch FROM cooldown_until - clock_timestamp())::float8
                     FROM email_rate_buckets
                    WHERE bucket = $1 AND cooldown_until > clock_timestamp()) AS seconds_to_cooled
             FROM email_send_slots
            WHERE bucket = $1 AND taken_at > clock_timestamp() - interval '1 hour'`,
          [bucket],
        ),
        boss.getQueueStats(queue),
      ]);
      const row = rows[0];
      const used = row?.used ?? 0;
      const windowSeconds = used >= budget.effective ? (row?.seconds_to_free ?? 0) : 0;
      const cooldownSeconds = row?.seconds_to_cooled ?? 0;
      // With persistQueueStats off there is one snapshot; otherwise the newest counts.
      const latest = stats.reduce<QueueStats | undefined>(
        (newest, snapshot) =>
          newest === undefined || snapshot.capturedOn > newest.capturedOn ? snapshot : newest,
        undefined,
      );
      return {
        used,
        effective: budget.effective,
        normalCap: budget.normalCap,
        secondsToNextSlot: Math.max(0, Math.ceil(Math.max(windowSeconds, cooldownSeconds))),
        coolingDownUntil: row?.cooling_until ?? null,
        waiting: latest?.readyCount ?? 0,
      };
    },
  };
}
