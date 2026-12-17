/**
 * Reading the admin audit log (written by admin/audit.ts): who changed what, newest first.
 *
 * Scoped in SQL like every admin read: a manager's queries carry their institution id, so
 * they read only the rows of their institution's targets. Rows without an institution
 * (senders, global settings, the suppression list, institution syncs) are for admins
 * only. Nothing secret is here: the diff never holds a key, secret or hash, and a
 * citizen's address in it was masked when it was written.
 */
import type { Queryable } from '../../db/transaction.js';
import { BadRequestError, NotFoundError } from '../../http/errors.js';
import type { AdminProfile, Scope } from '../admin/access.js';

export interface AuditSearch {
  /** occurred_at >= from. */
  from?: Date;
  /** occurred_at < to. */
  to?: Date;
  actorSub?: string;
  /** Exact, e.g. system.update. */
  action?: string;
  targetType?: string;
  targetId?: string;
  institutionId?: string;
  limit: number;
  cursor?: string;
}

export interface AuditLine {
  /** The row's id (a bigint), as text. */
  id: string;
  occurredAt: Date;
  actor: { sub: string; name: string | null; profile: AdminProfile };
  action: string;
  /** name: what people call it now (see SELECT); null when it has none to give. */
  target: { type: string; id: string | null; name: string | null };
  institution: { id: string; name: string | null } | null;
  diff: Record<string, unknown>;
  requestId: string | null;
}

interface Row {
  id: string;
  occurred_at: Date;
  actor_sub: string;
  actor_name: string | null;
  actor_profile: AdminProfile;
  action: string;
  target_type: string;
  target_id: string | null;
  target_name: string | null;
  institution_id: string | null;
  institution_name: string | null;
  diff: Record<string, unknown>;
  request_id: string | null;
}

/**
 * The person's name: the one recorded with the entry, else (entries from before
 * actor_name, 20270112120000) the latest one Avisa knows for the same sub, from their
 * other entries, then from their dashboard sessions. Read, never written back: the log
 * stays as it was written. Both lookups are indexed by sub.
 *
 * The target's name, read now (not when the entry was written): a system's display name,
 * a template's key with its system, a sender's name or address, an institution's name.
 * Null for a target without a name (Avisa's settings) or one with nothing to look up
 * (the suppression list's target id is already the masked address). Ids are compared as
 * text: target_id is text, and these tables are small.
 */
const SELECT = `
  SELECT a.id::text AS id, a.occurred_at, a.actor_sub,
         coalesce(
           a.actor_name,
           (SELECT x.actor_name FROM admin_audit_log x
             WHERE x.actor_sub = a.actor_sub AND x.actor_name IS NOT NULL
             ORDER BY x.id DESC LIMIT 1),
           (SELECT s.name FROM user_sessions s
             WHERE s.sub = a.actor_sub AND s.name IS NOT NULL
             ORDER BY s.last_seen_at DESC LIMIT 1)
         ) AS actor_name,
         a.actor_profile,
         a.action, a.target_type, a.target_id, a.institution_id, i.name AS institution_name,
         CASE a.target_type
           WHEN 'system' THEN ts.display_name
           WHEN 'template' THEN tt.key || coalesce(' · ' || tts.display_name, '')
           WHEN 'sms-sender' THEN tss.name
           WHEN 'email-sender' THEN tes.address
           WHEN 'institution' THEN ti.name
         END AS target_name,
         a.diff, a.request_id
    FROM admin_audit_log a
    LEFT JOIN institutions i ON i.id = a.institution_id
    LEFT JOIN systems ts ON a.target_type = 'system' AND ts.id::text = a.target_id
    LEFT JOIN templates tt ON a.target_type = 'template' AND tt.id::text = a.target_id
    LEFT JOIN systems tts ON tts.id = tt.system_id
    LEFT JOIN sms_senders tss ON a.target_type = 'sms-sender' AND tss.id::text = a.target_id
    LEFT JOIN email_senders tes
           ON a.target_type = 'email-sender' AND tes.id::text = a.target_id
    LEFT JOIN institutions ti ON a.target_type = 'institution' AND ti.id = a.target_id`;

function toLine(row: Row): AuditLine {
  return {
    id: row.id,
    occurredAt: row.occurred_at,
    actor: { sub: row.actor_sub, name: row.actor_name, profile: row.actor_profile },
    action: row.action,
    target: { type: row.target_type, id: row.target_id, name: row.target_name },
    institution:
      row.institution_id === null ? null : { id: row.institution_id, name: row.institution_name },
    diff: row.diff,
    requestId: row.request_id,
  };
}

/** A bigint id as text: digits only, within bigint. */
const ID_PATTERN = /^[1-9][0-9]{0,18}$/;

export function isAuditId(value: string): boolean {
  return ID_PATTERN.test(value) && BigInt(value) <= 9_223_372_036_854_775_807n;
}

/**
 * Keyset cursor: the last line's id. The id follows the order of the inserts, so it is
 * the order of the log (occurred_at is the transaction's start, and can tie or cross).
 */
function encodeCursor(line: AuditLine): string {
  return Buffer.from(line.id).toString('base64url');
}

function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, 'base64url').toString('utf8');
  if (!isAuditId(id)) {
    throw new BadRequestError('O cursor não é válido: use o nextCursor da página anterior.');
  }
  return id;
}

export async function searchAudit(
  db: Queryable,
  scope: Scope,
  search: AuditSearch,
): Promise<{ items: AuditLine[]; nextCursor: string | null }> {
  const before = search.cursor === undefined ? null : decodeCursor(search.cursor);
  const { rows } = await db.query<Row>(
    `${SELECT}
      WHERE ($1::text IS NULL OR a.institution_id = $1)
        AND ($2::text IS NULL OR a.institution_id = $2)
        AND ($3::timestamptz IS NULL OR a.occurred_at >= $3)
        AND ($4::timestamptz IS NULL OR a.occurred_at < $4)
        AND ($5::text IS NULL OR a.actor_sub = $5)
        AND ($6::text IS NULL OR a.action = $6)
        AND ($7::text IS NULL OR a.target_type = $7)
        AND ($8::text IS NULL OR a.target_id = $8)
        AND ($9::bigint IS NULL OR a.id < $9)
      ORDER BY a.id DESC
      LIMIT $10`,
    [
      scope.institutionId,
      search.institutionId ?? null,
      search.from ?? null,
      search.to ?? null,
      search.actorSub ?? null,
      search.action ?? null,
      search.targetType ?? null,
      search.targetId ?? null,
      before,
      search.limit + 1,
    ],
  );
  const items = rows.slice(0, search.limit).map(toLine);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > search.limit && last !== undefined ? encodeCursor(last) : null,
  };
}

/** One row; 404 when it does not exist or is outside the scope (no hint which). */
export async function findAuditEntry(db: Queryable, scope: Scope, id: string): Promise<AuditLine> {
  const { rows } = await db.query<Row>(
    `${SELECT} WHERE a.id = $1::bigint AND ($2::text IS NULL OR a.institution_id = $2)`,
    [id, scope.institutionId],
  );
  const row = rows[0];
  if (row === undefined) throw new NotFoundError('Registo de auditoria não encontrado.');
  return toLine(row);
}
