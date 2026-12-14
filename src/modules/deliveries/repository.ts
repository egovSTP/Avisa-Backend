/**
 * What the delivery workers read and write besides status changes (those go through the
 * state machine). Plain SQL until the Prisma client arrives.
 */
import type pg from 'pg';
import type { DeliveryToSend } from '../../channels/handler.js';
import type { DeliveryChannel } from '../../queue/delivery-queue.js';
import type { DeliveryStatus } from '../notifications/schemas.js';

/** PostgreSQL: lock_not_available, raised by FOR UPDATE NOWAIT. */
export const PG_LOCK_NOT_AVAILABLE = '55P03';

export interface LockedDelivery extends DeliveryToSend {
  status: DeliveryStatus;
  /** False once the retention purge has deleted the content. */
  hasContent: boolean;
}

interface LockedRow {
  id: string;
  notification_id: string;
  channel: DeliveryChannel;
  status: DeliveryStatus;
  attempts: number;
  provider_reference: string | null;
  sms_sender_id: string | null;
  email_sender_id: string | null;
  system_id: string;
  recipient_phone: string | null;
  recipient_email: string | null;
  recipient_user_id: string | null;
  has_content: boolean;
  sms_text: string | null;
  email_subject: string | null;
  email_text: string | null;
  email_html: string | null;
  inapp_title: string | null;
  inapp_body: string | null;
  inapp_link: string | null;
}

export interface DeliveryRepository {
  /**
   * Locks the delivery for this transaction and loads what a handler needs. Throws a
   * lock_not_available error (55P03) at once if another worker holds it. Null if missing.
   */
  lockForSend(client: pg.PoolClient, deliveryId: string): Promise<LockedDelivery | null>;
  /** An attempt that will be retried: the delivery stays queued. */
  recordRetry(
    client: pg.PoolClient,
    deliveryId: string,
    retry: { errorCode: string; providerRef: string | null; countAttempt: boolean },
  ): Promise<void>;
}

export function pgDeliveryRepository(): DeliveryRepository {
  return {
    async lockForSend(client, deliveryId) {
      const { rows } = await client.query<LockedRow>(
        `SELECT d.id, d.notification_id, d.channel, d.status, d.attempts, d.provider_reference,
                d.sms_sender_id, d.email_sender_id, n.system_id,
                n.recipient_phone, n.recipient_email, n.recipient_user_id,
                c.notification_id IS NOT NULL AS has_content,
                c.sms_text, c.email_subject, c.email_text, c.email_html, c.inapp_title, c.inapp_body,
                c.inapp_link
           FROM deliveries d
           JOIN notifications n ON n.id = d.notification_id
           LEFT JOIN notification_contents c ON c.notification_id = d.notification_id
          WHERE d.id = $1
            FOR UPDATE OF d NOWAIT`,
        [deliveryId],
      );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        deliveryId: row.id,
        notificationId: row.notification_id,
        channel: row.channel,
        status: row.status,
        systemId: row.system_id,
        attempts: row.attempts,
        providerReference: row.provider_reference,
        recipient: {
          phone: row.recipient_phone,
          email: row.recipient_email,
          userId: row.recipient_user_id,
        },
        smsSenderId: row.sms_sender_id,
        emailSenderId: row.email_sender_id,
        hasContent: row.has_content,
        content: {
          smsText: row.sms_text,
          emailSubject: row.email_subject,
          emailText: row.email_text,
          emailHtml: row.email_html,
          inappTitle: row.inapp_title,
          inappBody: row.inapp_body,
          inappLink: row.inapp_link,
        },
      };
    },

    async recordRetry(client, deliveryId, retry) {
      await client.query(
        `UPDATE deliveries
            SET attempts = attempts + $2, last_error = $3,
                provider_reference = COALESCE($4, provider_reference), updated_at = now()
          WHERE id = $1 AND status = 'queued'`,
        [deliveryId, retry.countAttempt ? 1 : 0, retry.errorCode, retry.providerRef],
      );
    },
  };
}
