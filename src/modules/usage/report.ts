/**
 * The usage report (T4.2): SMS messages, SMS parts and e-mails over a period of days
 * (UTC, both included), per institution, per system or per SMS sender, for billing each
 * institution and for the dashboard.
 *
 * Read from the daily counters, which count a message when its provider accepted it:
 * sms_usage_daily (T2.2) and usage_daily.emails. Each row carries the institution the
 * system belonged to on the day, so a system that moved is billed to each in turn (and
 * appears once per institution when grouped by system). E-mails have no SMS sender: per
 * sender, emails is null.
 *
 * A manager's report reads only their institution's rows (scope).
 */
import type { Queryable } from '../../db/transaction.js';
import type { Scope } from '../admin/access.js';

export const USAGE_GROUPS = ['institution', 'system', 'sender'] as const;
export type UsageGroup = (typeof USAGE_GROUPS)[number];

export interface UsageRow {
  id: string;
  /** Institution name, system name (slug) or Sender ID. */
  name: string;
  /** Per system: the institution it belonged to. Otherwise null. */
  institution: { id: string; name: string } | null;
  smsMessages: number;
  smsParts: number;
  /** Null per sender: e-mails are not counted per SMS sender. */
  emails: number | null;
}

export interface UsageReport {
  from: string;
  to: string;
  groupBy: UsageGroup;
  rows: UsageRow[];
  totals: { smsMessages: number; smsParts: number; emails: number | null };
}

export interface UsageQuery {
  /** YYYY-MM-DD, UTC, included. */
  from: string;
  to: string;
  groupBy: UsageGroup;
}

interface Row {
  id: string;
  name: string | null;
  institution_id: string | null;
  institution_name: string | null;
  sms_messages: string;
  sms_parts: string;
  emails: string | null;
}

/** The filter every source shares: the period, and the manager's institution. */
const PERIOD = `day BETWEEN $1::date AND $2::date AND ($3::text IS NULL OR institution_id = $3)`;

const QUERIES: Readonly<Record<UsageGroup, string>> = {
  institution: `
    WITH sms AS (
      SELECT institution_id, sum(messages) AS messages, sum(parts) AS parts
        FROM sms_usage_daily WHERE ${PERIOD} GROUP BY institution_id),
    mail AS (
      SELECT institution_id, sum(emails) AS emails
        FROM usage_daily WHERE ${PERIOD} GROUP BY institution_id)
    SELECT k.institution_id AS id, i.name, NULL AS institution_id, NULL AS institution_name,
           COALESCE(sms.messages, 0)::text AS sms_messages,
           COALESCE(sms.parts, 0)::text AS sms_parts,
           COALESCE(mail.emails, 0)::text AS emails
      FROM (SELECT institution_id FROM sms UNION SELECT institution_id FROM mail) k
      LEFT JOIN sms USING (institution_id)
      LEFT JOIN mail USING (institution_id)
      LEFT JOIN institutions i ON i.id = k.institution_id
     ORDER BY i.name, k.institution_id`,
  system: `
    WITH sms AS (
      SELECT system_id, institution_id, sum(messages) AS messages, sum(parts) AS parts
        FROM sms_usage_daily WHERE ${PERIOD} GROUP BY system_id, institution_id),
    mail AS (
      SELECT system_id, institution_id, sum(emails) AS emails
        FROM usage_daily WHERE ${PERIOD} GROUP BY system_id, institution_id)
    SELECT k.system_id::text AS id, y.name, k.institution_id, i.name AS institution_name,
           COALESCE(sms.messages, 0)::text AS sms_messages,
           COALESCE(sms.parts, 0)::text AS sms_parts,
           COALESCE(mail.emails, 0)::text AS emails
      FROM (SELECT system_id, institution_id FROM sms
            UNION SELECT system_id, institution_id FROM mail) k
      LEFT JOIN sms USING (system_id, institution_id)
      LEFT JOIN mail USING (system_id, institution_id)
      LEFT JOIN systems y ON y.id = k.system_id
      LEFT JOIN institutions i ON i.id = k.institution_id
     ORDER BY y.name, i.name, k.institution_id`,
  sender: `
    SELECT u.sms_sender_id::text AS id, s.name, NULL AS institution_id, NULL AS institution_name,
           sum(u.messages)::text AS sms_messages, sum(u.parts)::text AS sms_parts,
           NULL AS emails
      FROM sms_usage_daily u JOIN sms_senders s ON s.id = u.sms_sender_id
     WHERE u.day BETWEEN $1::date AND $2::date
       AND ($3::text IS NULL OR u.institution_id = $3)
     GROUP BY u.sms_sender_id, s.name
     ORDER BY s.name`,
};

export async function usageReport(
  db: Queryable,
  scope: Scope,
  query: UsageQuery,
): Promise<UsageReport> {
  const { rows } = await db.query<Row>(QUERIES[query.groupBy], [
    query.from,
    query.to,
    scope.institutionId,
  ]);
  const usage = rows.map((row): UsageRow => ({
    id: row.id,
    name: row.name ?? row.id,
    institution:
      row.institution_id === null
        ? null
        : { id: row.institution_id, name: row.institution_name ?? row.institution_id },
    smsMessages: Number(row.sms_messages),
    smsParts: Number(row.sms_parts),
    emails: row.emails === null ? null : Number(row.emails),
  }));
  const sum = (pick: (row: UsageRow) => number) => usage.reduce((n, row) => n + pick(row), 0);
  return {
    from: query.from,
    to: query.to,
    groupBy: query.groupBy,
    rows: usage,
    totals: {
      smsMessages: sum((row) => row.smsMessages),
      smsParts: sum((row) => row.smsParts),
      emails: query.groupBy === 'sender' ? null : sum((row) => row.emails ?? 0),
    },
  };
}

export const CSV_COLUMNS = [
  'id',
  'name',
  'institution_id',
  'institution_name',
  'sms_messages',
  'sms_parts',
  'emails',
] as const;

/**
 * One CSV field (RFC 4180). Text that a spreadsheet would run as a formula (= + - @, tab,
 * carriage return first) gets a leading apostrophe: names come from outside Avisa.
 */
export function csvField(value: string | number | null): string {
  if (value === null) return '';
  if (typeof value === 'number') return String(value);
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** The report as CSV: a header line, one line per row, CRLF line ends. No totals line. */
export function usageCsv(report: UsageReport): string {
  const lines = [CSV_COLUMNS.join(',')];
  for (const row of report.rows) {
    lines.push(
      [
        row.id,
        row.name,
        row.institution?.id ?? null,
        row.institution?.name ?? null,
        row.smsMessages,
        row.smsParts,
        row.emails,
      ]
        .map(csvField)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}
