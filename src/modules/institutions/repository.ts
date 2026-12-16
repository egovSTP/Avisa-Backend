/**
 * The institutions cache (T4.1), read for the admin API. A manager's scope limits every
 * query to their own institution, in SQL.
 */
import type { Queryable } from '../../db/transaction.js';
import type { Scope } from '../admin/access.js';

export interface SenderRef {
  id: string;
  address: string;
  active: boolean;
}

export interface InstitutionRecord {
  id: string;
  name: string;
  acronym: string | null;
  status: string;
  codeUg: string | null;
  ministryName: string | null;
  syncedAt: Date;
  defaultEmailSender: SenderRef | null;
  systemCount: number;
}

interface Row {
  id: string;
  name: string;
  acronym: string | null;
  status: string;
  code_ug: string | null;
  ministry_name: string | null;
  synced_at: Date;
  sender_id: string | null;
  sender_address: string | null;
  sender_active: boolean | null;
  system_count: number;
}

const SELECT = `
  SELECT i.id, i.name, i.acronym, i.status, i.code_ug, i.ministry_name, i.synced_at,
         e.id AS sender_id, e.address AS sender_address, e.active AS sender_active,
         (SELECT count(*)::int FROM systems s WHERE s.institution_id = i.id) AS system_count
    FROM institutions i
    LEFT JOIN email_senders e ON e.id = i.default_email_sender_id`;

function toRecord(row: Row): InstitutionRecord {
  return {
    id: row.id,
    name: row.name,
    acronym: row.acronym,
    status: row.status,
    codeUg: row.code_ug,
    ministryName: row.ministry_name,
    syncedAt: row.synced_at,
    defaultEmailSender:
      row.sender_id === null || row.sender_address === null
        ? null
        : { id: row.sender_id, address: row.sender_address, active: row.sender_active === true },
    systemCount: row.system_count,
  };
}

export interface InstitutionFilter {
  /** Part of the name, code or ministry, case ignored. */
  search?: string;
  status?: string;
}

export async function listInstitutions(
  db: Queryable,
  scope: Scope,
  filter: InstitutionFilter = {},
): Promise<InstitutionRecord[]> {
  const { rows } = await db.query<Row>(
    `${SELECT}
      WHERE ($1::text IS NULL OR i.id = $1)
        AND ($2::text IS NULL OR i.status = lower($2))
        AND ($3::text IS NULL
             OR strpos(lower(i.name || ' ' || coalesce(i.code_ug, '') || ' '
                             || coalesce(i.ministry_name, '')), lower($3)) > 0)
      ORDER BY i.name, i.id`,
    [scope.institutionId, filter.status ?? null, filter.search ?? null],
  );
  return rows.map(toRecord);
}

export async function findInstitution(
  db: Queryable,
  scope: Scope,
  id: string,
): Promise<InstitutionRecord | null> {
  const { rows } = await db.query<Row>(
    `${SELECT} WHERE i.id = $1 AND ($2::text IS NULL OR i.id = $2)`,
    [id, scope.institutionId],
  );
  const row = rows[0];
  return row === undefined ? null : toRecord(row);
}
