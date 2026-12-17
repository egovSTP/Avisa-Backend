/**
 * The admin audit log (T4.1): one row per admin write, inserted with the write's own
 * client so both commit or neither does. avisa_app may only insert and read it.
 *
 * The diff lists the fields written, { field: { from, to } }, built by changes(). Callers
 * pass only non-secret fields: never a key, a secret, a hash or a credential's value. A
 * citizen's e-mail address (the suppression list) goes in masked.
 *
 * Read back by GET /admin/audit (modules/audit): admins see every row, a manager only
 * those of their institution.
 */
import type pg from 'pg';
import { withTransaction, type Queryable } from '../../db/transaction.js';
import type { AdminActor } from './access.js';

export interface AuditEntry {
  /** e.g. system.update: <target>.<verb>. */
  action: string;
  targetType: string;
  targetId: string | null;
  /** The institution the target belongs to, when it has one. */
  institutionId: string | null;
  diff: Record<string, unknown>;
}

export interface FieldChange {
  from: unknown;
  to: unknown;
}

function comparable(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (value === undefined) return null;
  return value;
}

/**
 * The fields whose value differs between before and after. A field missing from after
 * was not written and is left out. before null: a creation, every field from null.
 */
export function changes(
  before: Readonly<Record<string, unknown>> | null,
  after: Readonly<Record<string, unknown>>,
): Record<string, FieldChange> {
  const diff: Record<string, FieldChange> = {};
  for (const [field, value] of Object.entries(after)) {
    if (value === undefined) continue;
    const from = comparable(before?.[field]);
    const to = comparable(value);
    if (JSON.stringify(from) !== JSON.stringify(to)) diff[field] = { from, to };
  }
  return diff;
}

export async function recordAudit(
  db: Queryable,
  actor: AdminActor,
  entry: AuditEntry,
): Promise<void> {
  await db.query(
    `INSERT INTO admin_audit_log
       (actor_sub, actor_name, actor_profile, action, target_type, target_id, institution_id,
        diff, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
    [
      actor.sub,
      actor.name,
      actor.profile,
      entry.action,
      entry.targetType,
      entry.targetId,
      entry.institutionId,
      JSON.stringify(entry.diff),
      actor.requestId,
    ],
  );
}

/**
 * Runs a write and records its audit rows in one transaction. work returns the result
 * and the entries (none: nothing changed, nothing recorded).
 */
export async function auditedWrite<T>(
  pool: pg.Pool,
  actor: AdminActor,
  work: (client: pg.PoolClient) => Promise<{ result: T; audit: AuditEntry | AuditEntry[] | null }>,
): Promise<T> {
  return withTransaction(pool, async (client) => {
    const { result, audit } = await work(client);
    const entries = audit === null ? [] : Array.isArray(audit) ? audit : [audit];
    for (const entry of entries) await recordAudit(client, actor, entry);
    return result;
  });
}
