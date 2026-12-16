/**
 * Systems as the admin API sees them (T4.1). Every read takes a scope: a manager's
 * queries carry their institution id in the WHERE clause, so another institution's system
 * is never read (the route answers 404).
 */
import type { Queryable } from '../../db/transaction.js';
import type { Scope } from '../admin/access.js';
import {
  EMAIL_OPTIONS_COLUMNS,
  EMAIL_OPTIONS_JOINS,
  effectiveEmailSender,
  emailOptionsOf,
  type EmailOptionsRow,
  type EmailSenderSource,
} from '../senders/repository.js';

export type SystemStatus = 'active' | 'suspended' | 'retired';

export interface SmsSenderRef {
  id: string;
  name: string;
  active: boolean;
}

export interface EmailSenderRef {
  id: string;
  address: string;
  active: boolean;
}

/** The writable fields, as stored. */
export interface SystemFields {
  displayName: string;
  institutionId: string;
  status: SystemStatus;
  wso2ApplicationId: string | null;
  wso2ClientId: string | null;
  webhookUrl: string | null;
  defaultSmsSenderId: string | null;
  emailSenderOverrideId: string | null;
  emailReplyTo: string | null;
  emailLogoUrl: string | null;
  smsDailyLimit: number | null;
  emailDailyLimit: number | null;
  requestsPerMinuteLimit: number | null;
  recipientHourlyLimit: number | null;
  /** The clientId of the system's Keycloak client in Autentica (T6.2). */
  autenticaClientId: string | null;
  /** Other institutions whose groups it may send to (T6.2), sorted. */
  groupInstitutionIds: string[];
}

export interface SystemSummary {
  id: string;
  name: string;
  displayName: string;
  status: SystemStatus;
  institution: { id: string; name: string; status: string };
  /** The SMS Sender IDs assigned to it, by name. */
  smsSenders: SmsSenderRef[];
  defaultSmsSender: SmsSenderRef | null;
  /** What the system's e-mails go from when the request names no sender. */
  effectiveEmailSender: (EmailSenderRef & { source: EmailSenderSource }) | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SystemRecord extends SystemSummary, SystemFields {
  emailSenderOverride: EmailSenderRef | null;
}

interface SummaryRow extends EmailOptionsRow {
  id: string;
  name: string;
  display_name: string;
  status: SystemStatus;
  institution_id: string;
  institution_name: string;
  institution_status: string;
  created_at: Date;
  updated_at: Date;
  default_sms_sender_id: string | null;
  sms_senders: SmsSenderRef[];
}

interface FullRow extends SummaryRow {
  wso2_application_id: string | null;
  wso2_client_id: string | null;
  webhook_url: string | null;
  email_sender_override_id: string | null;
  email_reply_to: string | null;
  email_logo_url: string | null;
  sms_daily_limit: number | null;
  email_daily_limit: number | null;
  requests_per_minute_limit: number | null;
  recipient_hourly_limit: number | null;
  autentica_client_id: string | null;
  group_institution_ids: string[];
}

function toSummary(row: SummaryRow): SystemSummary {
  const effective = effectiveEmailSender(emailOptionsOf(row));
  const smsSenders = row.sms_senders;
  return {
    id: row.id,
    name: row.name,
    displayName: row.display_name,
    status: row.status,
    institution: {
      id: row.institution_id,
      name: row.institution_name,
      status: row.institution_status,
    },
    smsSenders,
    defaultSmsSender: smsSenders.find((s) => s.id === row.default_sms_sender_id) ?? null,
    effectiveEmailSender:
      effective === null
        ? null
        : {
            id: effective.sender.id,
            address: effective.sender.name,
            active: effective.sender.active,
            source: effective.source,
          },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** For `systems y JOIN institutions i ... ${SUMMARY_JOINS}`. */
const SUMMARY_COLUMNS = `y.id, y.name, y.display_name, y.status, y.institution_id,
  i.name AS institution_name, i.status AS institution_status, y.created_at, y.updated_at,
  y.default_sms_sender_id,
  coalesce((SELECT json_agg(json_build_object('id', s.id, 'name', s.name, 'active', s.active)
                            ORDER BY s.name)
              FROM system_sms_senders a JOIN sms_senders s ON s.id = a.sms_sender_id
             WHERE a.system_id = y.id), '[]'::json) AS sms_senders,
  ${EMAIL_OPTIONS_COLUMNS}`;
const SUMMARY_JOINS = EMAIL_OPTIONS_JOINS;

export interface SystemFilter {
  institutionId?: string;
  status?: SystemStatus;
  /** Part of the name or display name, case ignored. */
  search?: string;
}

export async function listSystems(
  db: Queryable,
  scope: Scope,
  filter: SystemFilter = {},
): Promise<SystemSummary[]> {
  const { rows } = await db.query<SummaryRow>(
    `SELECT ${SUMMARY_COLUMNS}
       FROM systems y JOIN institutions i ON i.id = y.institution_id
       ${SUMMARY_JOINS}
      WHERE ($1::text IS NULL OR y.institution_id = $1)
        AND ($2::text IS NULL OR y.institution_id = $2)
        AND ($3::system_status IS NULL OR y.status = $3)
        AND ($4::text IS NULL OR strpos(lower(y.name || ' ' || y.display_name), lower($4)) > 0)
      ORDER BY y.display_name, y.id`,
    [
      scope.institutionId,
      filter.institutionId ?? null,
      filter.status ?? null,
      filter.search ?? null,
    ],
  );
  return rows.map(toSummary);
}

/** The system, if the scope may see it. */
export async function findSystem(
  db: Queryable,
  scope: Scope,
  id: string,
): Promise<SystemRecord | null> {
  const { rows } = await db.query<FullRow>(
    `SELECT ${SUMMARY_COLUMNS}, y.wso2_application_id, y.wso2_client_id, y.webhook_url,
            y.email_sender_override_id,
            y.email_reply_to, y.email_logo_url, y.sms_daily_limit, y.email_daily_limit,
            y.requests_per_minute_limit, y.recipient_hourly_limit, y.autentica_client_id,
            y.group_institution_ids
       FROM systems y
       JOIN institutions i ON i.id = y.institution_id
       ${SUMMARY_JOINS}
      WHERE y.id = $1 AND ($2::text IS NULL OR y.institution_id = $2)`,
    [id, scope.institutionId],
  );
  const row = rows[0];
  if (row === undefined) return null;

  return {
    ...toSummary(row),
    institutionId: row.institution_id,
    wso2ApplicationId: row.wso2_application_id,
    wso2ClientId: row.wso2_client_id,
    webhookUrl: row.webhook_url,
    defaultSmsSenderId: row.default_sms_sender_id,
    emailSenderOverrideId: row.email_sender_override_id,
    emailReplyTo: row.email_reply_to,
    emailLogoUrl: row.email_logo_url,
    smsDailyLimit: row.sms_daily_limit,
    emailDailyLimit: row.email_daily_limit,
    requestsPerMinuteLimit: row.requests_per_minute_limit,
    recipientHourlyLimit: row.recipient_hourly_limit,
    autenticaClientId: row.autentica_client_id,
    groupInstitutionIds: [...row.group_institution_ids].sort(),
    emailSenderOverride:
      row.email_sender_override_id === null || row.override_address === null
        ? null
        : {
            id: row.email_sender_override_id,
            address: row.override_address,
            active: row.override_active === true,
          },
  };
}

/** The writable fields of a system, locked for update. No scope: admin writes only. */
export async function lockSystemFields(
  db: Queryable,
  id: string,
): Promise<(SystemFields & { id: string; name: string }) | null> {
  const { rows } = await db.query<{
    id: string;
    name: string;
    display_name: string;
    institution_id: string;
    status: SystemStatus;
    wso2_application_id: string | null;
    wso2_client_id: string | null;
    webhook_url: string | null;
    default_sms_sender_id: string | null;
    email_sender_override_id: string | null;
    email_reply_to: string | null;
    email_logo_url: string | null;
    sms_daily_limit: number | null;
    email_daily_limit: number | null;
    requests_per_minute_limit: number | null;
    recipient_hourly_limit: number | null;
    autentica_client_id: string | null;
    group_institution_ids: string[];
  }>(
    `SELECT id, name, display_name, institution_id, status, wso2_application_id, wso2_client_id,
            webhook_url, default_sms_sender_id, email_sender_override_id, email_reply_to,
            email_logo_url, sms_daily_limit, email_daily_limit, requests_per_minute_limit,
            recipient_hourly_limit, autentica_client_id, group_institution_ids
       FROM systems WHERE id = $1 FOR UPDATE`,
    [id],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    id: row.id,
    name: row.name,
    displayName: row.display_name,
    institutionId: row.institution_id,
    status: row.status,
    wso2ApplicationId: row.wso2_application_id,
    wso2ClientId: row.wso2_client_id,
    webhookUrl: row.webhook_url,
    defaultSmsSenderId: row.default_sms_sender_id,
    emailSenderOverrideId: row.email_sender_override_id,
    emailReplyTo: row.email_reply_to,
    emailLogoUrl: row.email_logo_url,
    smsDailyLimit: row.sms_daily_limit,
    emailDailyLimit: row.email_daily_limit,
    requestsPerMinuteLimit: row.requests_per_minute_limit,
    recipientHourlyLimit: row.recipient_hourly_limit,
    autenticaClientId: row.autentica_client_id,
    groupInstitutionIds: [...row.group_institution_ids].sort(),
  };
}

/** Column of each writable field. */
export const SYSTEM_COLUMNS: Readonly<Record<keyof SystemFields, string>> = {
  displayName: 'display_name',
  institutionId: 'institution_id',
  status: 'status',
  wso2ApplicationId: 'wso2_application_id',
  wso2ClientId: 'wso2_client_id',
  webhookUrl: 'webhook_url',
  defaultSmsSenderId: 'default_sms_sender_id',
  emailSenderOverrideId: 'email_sender_override_id',
  emailReplyTo: 'email_reply_to',
  emailLogoUrl: 'email_logo_url',
  smsDailyLimit: 'sms_daily_limit',
  emailDailyLimit: 'email_daily_limit',
  requestsPerMinuteLimit: 'requests_per_minute_limit',
  recipientHourlyLimit: 'recipient_hourly_limit',
  autenticaClientId: 'autentica_client_id',
  groupInstitutionIds: 'group_institution_ids',
};
