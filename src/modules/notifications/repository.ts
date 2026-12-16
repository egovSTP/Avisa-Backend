/**
 * Notifications, their content, deliveries and delivery events in PostgreSQL. Plain SQL
 * until the Prisma client arrives (see modules/api-keys/repository.ts).
 *
 * Every read takes the system id: a system only ever sees its own notifications
 * (CLAUDE.md, rule 5). Writes take the transaction's client.
 */
import type pg from 'pg';
import type { Queryable } from '../../db/transaction.js';
import type { Sealed } from '../confidential/content-cipher.js';
import type { Channel, DeliveryStatus } from './schemas.js';

export interface NewNotification {
  systemId: string;
  idempotencyKey: string;
  requestHash: string;
  reference: string | null;
  recipientPhone: string | null;
  recipientEmail: string | null;
  recipientUserId: string | null;
  /** A group recipient (T6.2): its client, role and institution; never its members. */
  recipientGroup?: { clientId: string; role: string; institutionId: string } | null;
  templateVersionId: string | null;
  callbackUrl: string | null;
  /** An admin test send (T4.1): who asked for it. Absent or null for a system's request. */
  testRequestedBy?: string | null;
  /**
   * A send from the dashboard (T9.1): who sent it. Absent or null for a system's request.
   * A test send is a dashboard one too, without it (origin dashboard, testRequestedBy).
   */
  sentBy?: { sub: string; name: string | null } | null;
  /** A confidential message (T9.2): its content goes in with insertSealedContent(). */
  confidential?: boolean;
}

export interface NewContent {
  variables: Record<string, unknown> | null;
  smsText: string | null;
  emailSubject: string | null;
  emailText: string | null;
  emailHtml: string | null;
  inappTitle: string | null;
  inappBody: string | null;
  inappLink: string | null;
  /** Days until the retention purge (T4.3) nulls the content and masks the recipient. */
  retentionDays: number;
}

export interface NewDelivery {
  channel: Channel;
  smsSenderId: string | null;
  emailSenderId: string | null;
  /** SMS only: the parts the text takes, known at acceptance (gsm7.ts). */
  smsParts: number | null;
}

export interface StoredDelivery {
  id: string;
  channel: Channel;
  status: DeliveryStatus;
}

/** What idempotency needs: the notification a key already belongs to. */
export interface KeyMatch {
  id: string;
  requestHash: string;
}

export interface DeliveryRecord {
  channel: Channel;
  status: DeliveryStatus;
  attempts: number;
  smsParts: number | null;
  lastError: string | null;
  /** inapp only: the people reached (T6.2). */
  recipientCount: number | null;
  createdAt: Date;
  sentAt: Date | null;
  deliveredAt: Date | null;
  failedAt: Date | null;
  updatedAt: Date;
}

export interface NotificationRecord {
  id: string;
  reference: string | null;
  createdAt: Date;
  template: { key: string; version: number } | null;
  deliveries: DeliveryRecord[];
}

/** What a system's group recipients depend on (T6.2). */
export interface GroupSettings {
  institutionId: string;
  /** The clientId of the system's Keycloak client; null: no groups. */
  autenticaClientId: string | null;
  /** Other institutions the admin API granted it. */
  groupInstitutionIds: string[];
}

export interface NotificationRepository {
  /** The system's group settings; null if the system does not exist. */
  findGroupSettings(systemId: string): Promise<GroupSettings | null>;
  findByIdempotencyKey(systemId: string, key: string): Promise<KeyMatch | null>;
  /** The system's notification with this id; null for another system's or none. */
  findForSystem(systemId: string, id: string): Promise<NotificationRecord | null>;
  /**
   * Inserts the notification unless the system already used the key (another request
   * got there first): then null, and nothing is written.
   */
  insertNotification(client: pg.PoolClient, notification: NewNotification): Promise<string | null>;
  insertContent(client: pg.PoolClient, notificationId: string, content: NewContent): Promise<void>;
  /**
   * A confidential notification's content (T9.2): only the ciphertext and its key id, every
   * clear column null; purged after retentionDays.
   */
  insertSealedContent(
    client: pg.PoolClient,
    notificationId: string,
    sealed: Sealed,
    retentionDays: number,
  ): Promise<void>;
  /** Each delivery starts queued, with its first event (null -> queued). */
  insertQueuedDeliveries(
    client: pg.PoolClient,
    notificationId: string,
    deliveries: readonly NewDelivery[],
  ): Promise<StoredDelivery[]>;
}

interface NotificationRow {
  id: string;
  reference: string | null;
  created_at: Date;
  template_key: string | null;
  template_version: number | null;
}

interface DeliveryRow {
  id: string;
  channel: Channel;
  status: DeliveryStatus;
  attempts: number;
  sms_parts: number | null;
  last_error: string | null;
  recipient_count: number | null;
  created_at: Date;
  sent_at: Date | null;
  delivered_at: Date | null;
  failed_at: Date | null;
  updated_at: Date;
}

export function pgNotificationRepository(db: Queryable): NotificationRepository {
  return {
    async findGroupSettings(systemId) {
      const { rows } = await db.query<{
        institution_id: string;
        autentica_client_id: string | null;
        group_institution_ids: string[];
      }>(
        `SELECT institution_id, autentica_client_id, group_institution_ids
           FROM systems WHERE id = $1`,
        [systemId],
      );
      const row = rows[0];
      return row === undefined
        ? null
        : {
            institutionId: row.institution_id,
            autenticaClientId: row.autentica_client_id,
            groupInstitutionIds: row.group_institution_ids,
          };
    },

    async findByIdempotencyKey(systemId, key) {
      const { rows } = await db.query<{ id: string; request_hash: string }>(
        'SELECT id, request_hash FROM notifications WHERE system_id = $1 AND idempotency_key = $2',
        [systemId, key],
      );
      const row = rows[0];
      return row === undefined ? null : { id: row.id, requestHash: row.request_hash };
    },

    async findForSystem(systemId, id) {
      const notification = await db.query<NotificationRow>(
        `SELECT n.id, n.reference, n.created_at, t.key AS template_key, v.version AS template_version
           FROM notifications n
           LEFT JOIN template_versions v ON v.id = n.template_version_id
           LEFT JOIN templates t ON t.id = v.template_id
          WHERE n.id = $1 AND n.system_id = $2`,
        [id, systemId],
      );
      const row = notification.rows[0];
      if (row === undefined) return null;

      // Channels in the enum's order: sms, email, inapp.
      const deliveries = await db.query<DeliveryRow>(
        `SELECT id, channel, status, attempts, sms_parts, last_error, recipient_count,
                created_at, sent_at, delivered_at, failed_at, updated_at
           FROM deliveries WHERE notification_id = $1 ORDER BY channel`,
        [id],
      );
      return {
        id: row.id,
        reference: row.reference,
        createdAt: row.created_at,
        template:
          row.template_key === null || row.template_version === null
            ? null
            : { key: row.template_key, version: row.template_version },
        deliveries: deliveries.rows.map((d) => ({
          channel: d.channel,
          status: d.status,
          attempts: d.attempts,
          smsParts: d.sms_parts,
          lastError: d.last_error,
          recipientCount: d.recipient_count,
          createdAt: d.created_at,
          sentAt: d.sent_at,
          deliveredAt: d.delivered_at,
          failedAt: d.failed_at,
          updatedAt: d.updated_at,
        })),
      };
    },

    async insertNotification(client, n) {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO notifications (system_id, idempotency_key, request_hash, reference,
                                    recipient_phone, recipient_email, recipient_user_id,
                                    template_version_id, callback_url, is_test,
                                    test_requested_by, recipient_group_client_id,
                                    recipient_group_role, recipient_group_institution_id,
                                    origin, sent_by_sub, sent_by_name, confidential)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text IS NOT NULL, $10, $11, $12, $13,
                 CASE WHEN $10::text IS NOT NULL OR $14::text IS NOT NULL
                      THEN 'dashboard' ELSE 'api' END::notification_origin, $14, $15, $16)
         ON CONFLICT (system_id, idempotency_key) DO NOTHING
         RETURNING id`,
        [
          n.systemId,
          n.idempotencyKey,
          n.requestHash,
          n.reference,
          n.recipientPhone,
          n.recipientEmail,
          n.recipientUserId,
          n.templateVersionId,
          n.callbackUrl,
          n.testRequestedBy ?? null,
          n.recipientGroup?.clientId ?? null,
          n.recipientGroup?.role ?? null,
          n.recipientGroup?.institutionId ?? null,
          n.sentBy?.sub ?? null,
          n.sentBy?.name ?? null,
          n.confidential === true,
        ],
      );
      return rows[0]?.id ?? null;
    },

    async insertContent(client, notificationId, c) {
      await client.query(
        `INSERT INTO notification_contents (notification_id, variables, sms_text, email_subject,
                                            email_text, email_html, inapp_title, inapp_body,
                                            inapp_link, purge_after)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(days => $10))`,
        [
          notificationId,
          c.variables === null ? null : JSON.stringify(c.variables),
          c.smsText,
          c.emailSubject,
          c.emailText,
          c.emailHtml,
          c.inappTitle,
          c.inappBody,
          c.inappLink,
          c.retentionDays,
        ],
      );
    },

    async insertSealedContent(client, notificationId, sealed, retentionDays) {
      await client.query(
        `INSERT INTO notification_contents (notification_id, sealed, key_id, purge_after)
         VALUES ($1, $2, $3, now() + make_interval(days => $4))`,
        [notificationId, sealed.data, sealed.keyId, retentionDays],
      );
    },

    async insertQueuedDeliveries(client, notificationId, deliveries) {
      const stored: StoredDelivery[] = [];
      for (const delivery of deliveries) {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO deliveries (notification_id, channel, sms_sender_id, email_sender_id, sms_parts)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [
            notificationId,
            delivery.channel,
            delivery.smsSenderId,
            delivery.emailSenderId,
            delivery.smsParts,
          ],
        );
        const id = rows[0]?.id;
        if (id === undefined) throw new Error('INSERT INTO deliveries returned no row');
        await client.query(
          `INSERT INTO delivery_events (delivery_id, from_status, to_status) VALUES ($1, NULL, 'queued')`,
          [id],
        );
        stored.push({ id, channel: delivery.channel, status: 'queued' });
      }
      return stored;
    },
  };
}
