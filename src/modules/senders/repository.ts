/**
 * The senders a system may use, for POST /notifications (CLAUDE.md, rule 5). The admin
 * API that assigns them comes in T4.1.
 *
 * - SMS: the Sender IDs assigned to the system (system_sms_senders), and its default.
 * - E-mail: the system's own sender (override), else its institution's default, else the
 *   global default (settings.default_email_sender_id, noreply@avisa.gov.st to start,
 *   changed by the admin API). Only when there is none at all does the worker fall back
 *   to SMTP_DEFAULT_FROM.
 */
import type { Queryable } from '../../db/transaction.js';

export interface SenderRecord {
  id: string;
  /** Sender ID for SMS, address for e-mail. */
  name: string;
  active: boolean;
}

export interface EmailSenderOptions {
  /** The system's own sender (systems.email_sender_override_id). */
  override: SenderRecord | null;
  /** Its institution's default (institutions.default_email_sender_id). */
  institutionDefault: SenderRecord | null;
  /** Avisa's default for everyone (settings.default_email_sender_id). */
  globalDefault: SenderRecord | null;
}

export type EmailSenderSource = 'system' | 'institution' | 'avisa';

/**
 * The sender a system's e-mails go from when the request names none: the first active
 * one of its own, its institution's and Avisa's default. Null when none is active (the
 * worker then uses SMTP_DEFAULT_FROM). The admin API shows it in the system view.
 */
export function effectiveEmailSender(
  options: EmailSenderOptions,
): { sender: SenderRecord; source: EmailSenderSource } | null {
  const candidates: [SenderRecord | null, EmailSenderSource][] = [
    [options.override, 'system'],
    [options.institutionDefault, 'institution'],
    [options.globalDefault, 'avisa'],
  ];
  for (const [sender, source] of candidates) {
    if (sender?.active === true) return { sender, source };
  }
  return null;
}

export interface SenderLookup {
  /** The SMS sender with this Sender ID, only if it is assigned to the system. */
  findAssignedSmsSender(systemId: string, name: string): Promise<SenderRecord | null>;
  /** The system's default SMS sender, if it has one. */
  findDefaultSmsSender(systemId: string): Promise<SenderRecord | null>;
  findEmailSenderOptions(systemId: string): Promise<EmailSenderOptions>;
}

interface SenderRow {
  id: string;
  name: string;
  active: boolean;
}

/** The columns EMAIL_OPTIONS_SELECT adds, read by emailOptionsOf. */
export interface EmailOptionsRow {
  override_id: string | null;
  override_address: string | null;
  override_active: boolean | null;
  default_id: string | null;
  default_address: string | null;
  default_active: boolean | null;
  global_id: string | null;
  global_address: string | null;
  global_active: boolean | null;
}

function sender(
  id: string | null,
  name: string | null,
  active: boolean | null,
): SenderRecord | null {
  return id === null || name === null ? null : { id, name, active: active === true };
}

/**
 * The three e-mail sender candidates of a system, for a query over `systems y JOIN
 * institutions i`: add EMAIL_OPTIONS_COLUMNS to its SELECT list and EMAIL_OPTIONS_JOINS
 * after its joins, then read each row with emailOptionsOf. Lets a list of systems work
 * out every effective sender in the same query.
 */
export const EMAIL_OPTIONS_COLUMNS = `o.id AS override_id, o.address AS override_address,
  o.active AS override_active, d.id AS default_id, d.address AS default_address,
  d.active AS default_active, g.id AS global_id, g.address AS global_address,
  g.active AS global_active`;

export const EMAIL_OPTIONS_JOINS = `LEFT JOIN email_senders o ON o.id = y.email_sender_override_id
  LEFT JOIN email_senders d ON d.id = i.default_email_sender_id
  LEFT JOIN settings t ON t.id
  LEFT JOIN email_senders g ON g.id = t.default_email_sender_id`;

export function emailOptionsOf(row: EmailOptionsRow): EmailSenderOptions {
  return {
    override: sender(row.override_id, row.override_address, row.override_active),
    institutionDefault: sender(row.default_id, row.default_address, row.default_active),
    globalDefault: sender(row.global_id, row.global_address, row.global_active),
  };
}

export function pgSenderLookup(db: Queryable): SenderLookup {
  return {
    async findAssignedSmsSender(systemId, name) {
      const { rows } = await db.query<SenderRow>(
        `SELECT s.id, s.name, s.active
           FROM system_sms_senders a JOIN sms_senders s ON s.id = a.sms_sender_id
          WHERE a.system_id = $1 AND s.name = $2`,
        [systemId, name],
      );
      return rows[0] ?? null;
    },

    async findDefaultSmsSender(systemId) {
      const { rows } = await db.query<SenderRow>(
        `SELECT s.id, s.name, s.active
           FROM systems y JOIN sms_senders s ON s.id = y.default_sms_sender_id
          WHERE y.id = $1`,
        [systemId],
      );
      return rows[0] ?? null;
    },

    async findEmailSenderOptions(systemId) {
      const { rows } = await db.query<EmailOptionsRow>(
        `SELECT ${EMAIL_OPTIONS_COLUMNS}
           FROM systems y
           JOIN institutions i ON i.id = y.institution_id
           ${EMAIL_OPTIONS_JOINS}
          WHERE y.id = $1`,
        [systemId],
      );
      const row = rows[0];
      if (row === undefined) {
        return { override: null, institutionDefault: null, globalDefault: null };
      }
      return emailOptionsOf(row);
    },
  };
}
