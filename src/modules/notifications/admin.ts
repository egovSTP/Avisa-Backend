/**
 * Notifications in the admin API (T4.1): search and one notification's delivery events.
 * Never the content (variables, texts) and never a full recipient: phone numbers and
 * addresses come back masked (99***45, j***@example.org), as in the logs. A manager sees
 * their institution's systems' notifications only, in SQL; another's is 404.
 *
 * A recipient can be searched for exactly (the whole number or address), so support can
 * answer "was something sent to this person?" without anyone reading the list in clear.
 * After the retention purge only the recipient's masked form and keyed hash are stored
 * (T4.3): the search matches the hash too, given RECIPIENT_HASH_KEY.
 *
 * The detail adds each delivery event and the webhook calls that reported it (T5.4).
 */
import type pg from 'pg';
import { BadRequestError, NotFoundError } from '../../http/errors.js';
import { maskEmail, maskPhone } from '../../logging/redact.js';
import type { Scope } from '../admin/access.js';
import { recipientHash, type RecipientHashKey } from '../retention/recipient-hash.js';
import { normalizeStpPhone } from './phone.js';
import type { Channel, DeliveryStatus } from './schemas.js';

export interface NotificationSearch {
  systemId?: string;
  institutionId?: string;
  status?: DeliveryStatus;
  channel?: Channel;
  from?: Date;
  to?: Date;
  /** A whole phone number or e-mail address. */
  recipient?: string;
  test?: boolean;
  limit: number;
  cursor?: string;
}

export interface DeliveryLine {
  channel: Channel;
  status: DeliveryStatus;
  attempts: number;
  lastError: string | null;
  /** SMS parts billed; null for other channels and before the SMS is sent. */
  smsParts: number | null;
  /** inapp only: the people reached (T6.2); null before delivery and for other channels. */
  recipients: number | null;
  sentAt: Date | null;
  deliveredAt: Date | null;
  failedAt: Date | null;
  updatedAt: Date;
}

export interface NotificationLine {
  id: string;
  system: { id: string; name: string; displayName: string; institutionId: string };
  reference: string | null;
  createdAt: Date;
  template: { key: string; version: number } | null;
  recipient: {
    phone: string | null;
    email: string | null;
    userId: boolean;
    /** A group recipient (T6.2): the role and institution, never the members. */
    group: { role: string; institutionId: string } | null;
  };
  test: boolean;
  /** Where it came from: a system through the PDI, or the dashboard (T9.1). */
  origin: 'api' | 'dashboard';
  /** Who sent it from the dashboard (not a test send); null otherwise. */
  sentBy: { sub: string; name: string | null } | null;
  /** A confidential message (T9.2): its content is never shown, as no content is. */
  confidential: boolean;
  deliveries: DeliveryLine[];
}

export interface DeliveryEventLine {
  channel: Channel;
  fromStatus: DeliveryStatus | null;
  toStatus: DeliveryStatus;
  providerStatus: string | null;
  detail: string | null;
  applied: boolean;
  kind: 'status_change' | 'unconfirmed';
  occurredAt: Date;
  recordedAt: Date;
  /** The webhook that reported this event to the system; null when none was due. */
  webhook: WebhookLine | null;
}

export type WebhookStatus = 'pending' | 'succeeded' | 'failed';

/** Never the URL (the system's configuration) nor any response body. */
export interface WebhookLine {
  status: WebhookStatus;
  attempts: {
    attempt: number;
    startedAt: Date;
    durationMs: number;
    responseStatus: number | null;
    error: string | null;
  }[];
}

export interface NotificationDetail extends NotificationLine {
  events: DeliveryEventLine[];
}

interface Row {
  id: string;
  system_id: string;
  system_name: string;
  system_display_name: string;
  institution_id: string;
  reference: string | null;
  created_at: Date;
  template_key: string | null;
  template_version: number | null;
  recipient_phone: string | null;
  recipient_email: string | null;
  recipient_user_id: string | null;
  recipient_group_role: string | null;
  recipient_group_institution_id: string | null;
  is_test: boolean;
  origin: 'api' | 'dashboard';
  sent_by_sub: string | null;
  sent_by_name: string | null;
  confidential: boolean;
  deliveries: (Omit<DeliveryLine, 'sentAt' | 'deliveredAt' | 'failedAt' | 'updatedAt'> & {
    sentAt: string | null;
    deliveredAt: string | null;
    failedAt: string | null;
    updatedAt: string;
  })[];
}

const date = (value: string | null): Date | null => (value === null ? null : new Date(value));

function toLine(row: Row): NotificationLine {
  return {
    id: row.id,
    system: {
      id: row.system_id,
      name: row.system_name,
      displayName: row.system_display_name,
      institutionId: row.institution_id,
    },
    reference: row.reference,
    createdAt: row.created_at,
    template:
      row.template_key === null || row.template_version === null
        ? null
        : { key: row.template_key, version: row.template_version },
    recipient: {
      phone: row.recipient_phone === null ? null : maskPhone(row.recipient_phone),
      email: row.recipient_email === null ? null : maskEmail(row.recipient_email),
      // The inbox's user id identifies a person too: only whether there is one.
      userId: row.recipient_user_id !== null,
      group:
        row.recipient_group_role === null || row.recipient_group_institution_id === null
          ? null
          : { role: row.recipient_group_role, institutionId: row.recipient_group_institution_id },
    },
    test: row.is_test,
    origin: row.origin,
    sentBy: row.sent_by_sub === null ? null : { sub: row.sent_by_sub, name: row.sent_by_name },
    confidential: row.confidential,
    deliveries: row.deliveries.map((d) => ({
      ...d,
      sentAt: date(d.sentAt),
      deliveredAt: date(d.deliveredAt),
      failedAt: date(d.failedAt),
      updatedAt: new Date(d.updatedAt),
    })),
  };
}

const SELECT = `
  SELECT n.id, n.system_id, y.name AS system_name, y.display_name AS system_display_name,
         y.institution_id, n.reference, n.created_at, t.key AS template_key,
         v.version AS template_version, n.recipient_phone, n.recipient_email,
         n.recipient_user_id, n.recipient_group_role, n.recipient_group_institution_id,
         n.is_test, n.origin, n.sent_by_sub, n.sent_by_name, n.confidential,
         coalesce((SELECT json_agg(json_build_object(
                     'channel', d.channel, 'status', d.status, 'attempts', d.attempts,
                     'lastError', d.last_error, 'smsParts', d.sms_parts,
                     'recipients', d.recipient_count, 'sentAt', d.sent_at,
                     'deliveredAt', d.delivered_at, 'failedAt', d.failed_at,
                     'updatedAt', d.updated_at) ORDER BY d.channel)
                     FROM deliveries d WHERE d.notification_id = n.id), '[]'::json) AS deliveries
    FROM notifications n
    JOIN systems y ON y.id = n.system_id
    LEFT JOIN template_versions v ON v.id = n.template_version_id
    LEFT JOIN templates t ON t.id = v.template_id`;

/** Keyset cursor: the last line's created_at and id. */
function encodeCursor(line: NotificationLine): string {
  return Buffer.from(`${line.createdAt.toISOString()}|${line.id}`).toString('base64url');
}

function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const createdAt = new Date(at ?? '');
  if (Number.isNaN(createdAt.getTime()) || id === undefined || !/^[0-9a-f-]{36}$/.test(id)) {
    throw new BadRequestError('O cursor não é válido: use o nextCursor da página anterior.');
  }
  return { createdAt, id };
}

interface RecipientFilter {
  /** As stored before the purge. */
  phone: string | null;
  email: string | null;
  /** The keyed hash stored after the purge; null without the key or a valid recipient. */
  phoneHash: string | null;
  emailHash: string | null;
}

/** The recipient searched for, in the forms it is stored. */
function recipientFilter(value: string, key: RecipientHashKey | null): RecipientFilter {
  if (value.includes('@')) {
    const email = value.trim().toLowerCase();
    return {
      phone: null,
      email,
      phoneHash: null,
      emailHash: key === null ? null : recipientHash(key, email),
    };
  }
  const phone = normalizeStpPhone(value);
  return {
    phone: phone.ok ? phone.e164 : value.trim(),
    email: null,
    phoneHash: key === null || !phone.ok ? null : recipientHash(key, phone.e164),
    emailHash: null,
  };
}

export async function searchNotifications(
  pool: Pick<pg.Pool, 'query'>,
  scope: Scope,
  search: NotificationSearch,
  hashKey: RecipientHashKey | null = null,
): Promise<{ items: NotificationLine[]; nextCursor: string | null }> {
  const after = search.cursor === undefined ? null : decodeCursor(search.cursor);
  const recipient =
    search.recipient === undefined ? null : recipientFilter(search.recipient, hashKey);
  const { rows } = await pool.query<Row>(
    `${SELECT}
      WHERE ($1::text IS NULL OR y.institution_id = $1)
        AND ($2::uuid IS NULL OR n.system_id = $2)
        AND ($3::text IS NULL OR y.institution_id = $3)
        AND ($4::timestamptz IS NULL OR n.created_at >= $4)
        AND ($5::timestamptz IS NULL OR n.created_at < $5)
        AND ($6::text IS NULL OR n.recipient_phone = $6
             OR ($14::text IS NOT NULL AND n.recipient_phone_hash = $14))
        AND ($7::text IS NULL OR n.recipient_email = $7
             OR ($15::text IS NOT NULL AND n.recipient_email_hash = $15))
        AND ($8::boolean IS NULL OR n.is_test = $8)
        AND ($9::delivery_status IS NULL AND $10::channel IS NULL
             OR EXISTS (SELECT 1 FROM deliveries d
                         WHERE d.notification_id = n.id
                           AND ($9::delivery_status IS NULL OR d.status = $9)
                           AND ($10::channel IS NULL OR d.channel = $10)))
        AND ($11::timestamptz IS NULL OR (n.created_at, n.id) < ($11, $12::uuid))
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT $13`,
    [
      scope.institutionId,
      search.systemId ?? null,
      search.institutionId ?? null,
      search.from ?? null,
      search.to ?? null,
      recipient?.phone ?? null,
      recipient?.email ?? null,
      search.test ?? null,
      search.status ?? null,
      search.channel ?? null,
      after?.createdAt ?? null,
      after?.id ?? null,
      search.limit + 1,
      recipient?.phoneHash ?? null,
      recipient?.emailHash ?? null,
    ],
  );
  const items = rows.slice(0, search.limit).map(toLine);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > search.limit && last !== undefined ? encodeCursor(last) : null,
  };
}

export async function findNotificationDetail(
  pool: Pick<pg.Pool, 'query'>,
  scope: Scope,
  id: string,
): Promise<NotificationDetail> {
  const { rows } = await pool.query<Row>(
    `${SELECT} WHERE n.id = $1 AND ($2::text IS NULL OR y.institution_id = $2)`,
    [id, scope.institutionId],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new NotFoundError('Não existe nenhuma notificação com este identificador.');
  }
  const events = await pool.query<{
    channel: Channel;
    from_status: DeliveryStatus | null;
    to_status: DeliveryStatus;
    provider_status: string | null;
    detail: string | null;
    applied: boolean;
    kind: 'status_change' | 'unconfirmed';
    occurred_at: Date;
    recorded_at: Date;
    webhook_status: WebhookStatus | null;
    webhook_attempts:
      | {
          attempt: number;
          startedAt: string;
          durationMs: number;
          responseStatus: number | null;
          error: string | null;
        }[]
      | null;
  }>(
    `SELECT d.channel, e.from_status, e.to_status, e.provider_status, e.detail, e.applied, e.kind,
            e.occurred_at, e.recorded_at, w.status AS webhook_status,
            (SELECT json_agg(json_build_object(
                      'attempt', a.attempt, 'startedAt', a.started_at,
                      'durationMs', a.duration_ms, 'responseStatus', a.response_status,
                      'error', a.error) ORDER BY a.attempt)
               FROM webhook_attempts a WHERE a.dispatch_id = w.id) AS webhook_attempts
       FROM delivery_events e JOIN deliveries d ON d.id = e.delivery_id
       LEFT JOIN webhook_dispatches w ON w.delivery_event_id = e.id
      WHERE d.notification_id = $1
      ORDER BY e.occurred_at, e.id`,
    [id],
  );
  return {
    ...toLine(row),
    events: events.rows.map((e) => ({
      channel: e.channel,
      fromStatus: e.from_status,
      toStatus: e.to_status,
      providerStatus: e.provider_status,
      detail: e.detail,
      applied: e.applied,
      kind: e.kind,
      occurredAt: e.occurred_at,
      recordedAt: e.recorded_at,
      webhook:
        e.webhook_status === null
          ? null
          : {
              status: e.webhook_status,
              attempts: (e.webhook_attempts ?? []).map((a) => ({
                ...a,
                startedAt: new Date(a.startedAt),
              })),
            },
    })),
  };
}
