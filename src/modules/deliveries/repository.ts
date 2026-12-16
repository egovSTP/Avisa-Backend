/**
 * What the delivery workers read and write besides status changes (those go through the
 * state machine). Plain SQL until the Prisma client arrives.
 */
import type pg from 'pg';
import type { DeliveryToSend } from '../../channels/handler.js';
import type { Sealed } from '../confidential/content-cipher.js';
import type { DeliveryChannel } from '../../queue/delivery-queue.js';
import type { DeliveryStatus } from '../notifications/schemas.js';

/** PostgreSQL: lock_not_available, raised by FOR NO KEY UPDATE NOWAIT. */
export const PG_LOCK_NOT_AVAILABLE = '55P03';

export interface LockedDelivery extends DeliveryToSend {
  status: DeliveryStatus;
  /** False when the notification has no content row. The retention purge (T4.3) keeps the
   * row and nulls its columns, which hasContentFor() in the processor sees. */
  hasContent: boolean;
  /**
   * A confidential notification's content, still sealed (T9.2): content is all null until
   * the processor opens it. Null for any other notification, and once purged.
   */
  sealed: Sealed | null;
}

interface LockedRow {
  id: string;
  notification_id: string;
  channel: DeliveryChannel;
  status: DeliveryStatus;
  attempts: number;
  provider_reference: string | null;
  provider_serial: string;
  ambiguous_attempts: number;
  high_priority: boolean;
  sms_sender_id: string | null;
  sms_sender_name: string | null;
  email_sender_id: string | null;
  email_sender_address: string | null;
  email_sender_credential_ref: string | null;
  system_id: string;
  system_display_name: string;
  system_email_reply_to: string | null;
  system_email_logo_url: string | null;
  recipient_phone: string | null;
  recipient_email: string | null;
  recipient_user_id: string | null;
  recipient_group_client_id: string | null;
  recipient_group_role: string | null;
  recipient_group_institution_id: string | null;
  has_content: boolean;
  confidential: boolean;
  sealed: Buffer | null;
  key_id: string | null;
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
    retry: {
      errorCode: string;
      providerRef: string | null;
      countAttempt: boolean;
      /** The provider may have taken this attempt: counted in ambiguous_attempts. */
      ambiguous?: boolean;
      /**
       * Left waiting for a delivery report: the end of its confirmation window (T2.3).
       * Set once; a later run does not move it.
       */
      confirmBy?: Date | null;
    },
  ): Promise<void>;
}

export function pgDeliveryRepository(): DeliveryRepository {
  return {
    async lockForSend(client, deliveryId) {
      const { rows } = await client.query<LockedRow>(
        `SELECT d.id, d.notification_id, d.channel, d.status, d.attempts, d.provider_reference,
                d.provider_serial::text AS provider_serial, d.ambiguous_attempts,
                COALESCE(t.high_priority, false) AS high_priority,
                d.sms_sender_id, s.name AS sms_sender_name, d.email_sender_id,
                e.address AS email_sender_address, e.credential_ref AS email_sender_credential_ref,
                n.system_id, y.display_name AS system_display_name,
                y.email_reply_to AS system_email_reply_to, y.email_logo_url AS system_email_logo_url,
                n.recipient_phone, n.recipient_email, n.recipient_user_id,
                n.recipient_group_client_id, n.recipient_group_role,
                n.recipient_group_institution_id,
                c.notification_id IS NOT NULL AS has_content, n.confidential,
                c.sealed, c.key_id,
                c.sms_text, c.email_subject, c.email_text, c.email_html, c.inapp_title, c.inapp_body,
                c.inapp_link
           FROM deliveries d
           JOIN notifications n ON n.id = d.notification_id
           JOIN systems y ON y.id = n.system_id
           LEFT JOIN email_senders e ON e.id = d.email_sender_id
           LEFT JOIN notification_contents c ON c.notification_id = d.notification_id
           LEFT JOIN sms_senders s ON s.id = d.sms_sender_id
           LEFT JOIN template_versions v ON v.id = n.template_version_id
           LEFT JOIN templates t ON t.id = v.template_id
          WHERE d.id = $1
            -- NO KEY UPDATE: still one run per delivery, but a row that references the
            -- delivery (an e-mail send slot, T3.2) can be inserted meanwhile. FOR UPDATE
            -- would block that foreign-key check, and with it the e-mail rate gate.
            FOR NO KEY UPDATE OF d NOWAIT`,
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
        systemDisplayName: row.system_display_name,
        systemEmailReplyTo: row.system_email_reply_to,
        systemEmailLogoUrl: row.system_email_logo_url,
        attempts: row.attempts,
        providerReference: row.provider_reference,
        providerSerial: row.provider_serial,
        ambiguousAttempts: row.ambiguous_attempts,
        highPriority: row.high_priority,
        recipient: {
          phone: row.recipient_phone,
          email: row.recipient_email,
          userId: row.recipient_user_id,
          group:
            row.recipient_group_client_id === null ||
            row.recipient_group_role === null ||
            row.recipient_group_institution_id === null
              ? null
              : {
                  clientId: row.recipient_group_client_id,
                  role: row.recipient_group_role,
                  institutionId: row.recipient_group_institution_id,
                },
        },
        smsSenderId: row.sms_sender_id,
        smsSenderName: row.sms_sender_name,
        emailSenderId: row.email_sender_id,
        emailSender:
          row.email_sender_address === null || row.email_sender_credential_ref === null
            ? null
            : {
                address: row.email_sender_address,
                credentialRef: row.email_sender_credential_ref,
              },
        hasContent: row.has_content,
        confidential: row.confidential,
        sealed:
          row.sealed === null || row.key_id === null
            ? null
            : { keyId: row.key_id, data: row.sealed },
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
                provider_reference = COALESCE($4, provider_reference),
                ambiguous_attempts = ambiguous_attempts + $5,
                next_attempt_at = COALESCE(next_attempt_at, $6::timestamptz),
                updated_at = now()
          WHERE id = $1 AND status = 'queued'`,
        [
          deliveryId,
          retry.countAttempt ? 1 : 0,
          retry.errorCode,
          retry.providerRef,
          retry.ambiguous === true ? 1 : 0,
          retry.confirmBy ?? null,
        ],
      );
    },
  };
}
