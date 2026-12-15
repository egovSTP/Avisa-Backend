/**
 * The e-mail suppression list (T3.3): addresses Avisa no longer sends to because they
 * bounced for good. POST /notifications checks it (a request to a suppressed address
 * fails its e-mail channel at once with EMAIL_SUPPRESSED); the bounce job adds to it
 * (modules/bounces); admins list it and remove addresses (T4.1, with its audit row).
 *
 * One row per address. Removing sets removed_at: the history stays, and a later hard
 * bounce suppresses the address again (the same row, removed_at cleared).
 */
import type { Queryable } from '../../db/transaction.js';

/** The error code of an e-mail delivery refused because its address is suppressed. */
export const EMAIL_SUPPRESSED = 'EMAIL_SUPPRESSED';

export type SuppressionReason = 'invalid_address' | 'repeated_hard_bounces';

export interface Suppression {
  address: string;
  reason: SuppressionReason;
  /** The DSN status that suppressed it, e.g. 5.1.1. */
  status: string;
  suppressedAt: Date;
  removedAt: Date | null;
  removedBy: string | null;
}

export interface SuppressionLookup {
  /** True while the address (any case) is on the list and not removed. */
  isSuppressed(address: string): Promise<boolean>;
}

export function pgSuppressionLookup(db: Queryable): SuppressionLookup {
  return {
    async isSuppressed(address) {
      const { rows } = await db.query(
        'SELECT 1 FROM email_suppressions WHERE address = $1 AND removed_at IS NULL',
        [address.toLowerCase()],
      );
      return rows.length > 0;
    },
  };
}

/**
 * Suppresses an address (again, if it had been removed). Returns false if it already was.
 * Inside the caller's transaction (the bounce that causes it).
 */
export async function suppress(
  db: Queryable,
  entry: { address: string; reason: SuppressionReason; status: string; bounceId: string },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO email_suppressions (address, reason, status, bounce_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (address) DO UPDATE
        SET reason = EXCLUDED.reason, status = EXCLUDED.status, bounce_id = EXCLUDED.bounce_id,
            suppressed_at = now(), removed_at = NULL, removed_by = NULL, updated_at = now()
      WHERE email_suppressions.removed_at IS NOT NULL`,
    [entry.address.toLowerCase(), entry.reason, entry.status, entry.bounceId],
  );
  return rowCount === 1;
}

/** When the address was last removed from the list, if ever: bounces before it no longer count. */
export async function lastRemoval(db: Queryable, address: string): Promise<Date | null> {
  const { rows } = await db.query<{ removed_at: Date | null }>(
    'SELECT removed_at FROM email_suppressions WHERE address = $1',
    [address.toLowerCase()],
  );
  return rows[0]?.removed_at ?? null;
}

/**
 * Removes an address from the list (T4.1, admins only; the caller writes the audit row
 * in the same transaction). False if it was not suppressed.
 */
export async function removeSuppression(
  db: Queryable,
  address: string,
  removedBy: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE email_suppressions SET removed_at = now(), removed_by = $2, updated_at = now()
      WHERE address = $1 AND removed_at IS NULL`,
    [address.toLowerCase(), removedBy],
  );
  return rowCount === 1;
}

/** The addresses suppressed now, newest first (T4.1 pages through them). */
export async function listSuppressions(
  db: Queryable,
  options: { limit?: number; offset?: number; address?: string } = {},
): Promise<Suppression[]> {
  const { rows } = await db.query<{
    address: string;
    reason: SuppressionReason;
    status: string;
    suppressed_at: Date;
    removed_at: Date | null;
    removed_by: string | null;
  }>(
    `SELECT address, reason, status, suppressed_at, removed_at, removed_by
       FROM email_suppressions
      WHERE removed_at IS NULL AND ($3::text IS NULL OR address = lower($3))
      ORDER BY suppressed_at DESC, address LIMIT $1 OFFSET $2`,
    [options.limit ?? 100, options.offset ?? 0, options.address ?? null],
  );
  return rows.map((row) => ({
    address: row.address,
    reason: row.reason,
    status: row.status,
    suppressedAt: row.suppressed_at,
    removedAt: row.removed_at,
    removedBy: row.removed_by,
  }));
}
