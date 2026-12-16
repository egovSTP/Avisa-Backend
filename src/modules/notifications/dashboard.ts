/**
 * Sending from the dashboard (T9.1, ADR 0011): a person with the admin or the institution
 * manager profile sends on behalf of one system they may manage.
 *
 * The system id in the body is a choice, checked here against the session's scope, never
 * an identity taken on trust (rule 1): an admin may choose any system, a manager only one
 * of their institution's (403 for the others, 404 for none). It must be active, as for a
 * system's own request. Everything after that is the API's: the same validation, the
 * system's senders and templates, its limits, idempotency, and one transaction with the
 * queue jobs (NotificationService.submitFromDashboard). The notification records origin
 * dashboard and who sent it. Nothing here logs or returns the content.
 *
 * preview() renders free text per channel as it would arrive: the SMS in GSM-7 with its
 * parts, the e-mail in the common layout with the system's name and logo, the in-app item.
 */
import type pg from 'pg';
import { layOutEmail } from '../../channels/email/message.js';
import { smsSize, toGsm7 } from '../../channels/sms/gsm7.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../http/errors.js';
import { isAdmin, type AdminActor } from '../admin/access.js';
import type { DashboardSendRequest } from './schemas.js';
import { DEFAULT_SMS_MAX_PARTS, type NotificationService, type SubmitResult } from './service.js';

export interface DashboardPreviewRequest {
  systemId: string;
  text: {
    sms?: string | undefined;
    emailSubject?: string | undefined;
    emailHtml?: string | undefined;
    emailText?: string | undefined;
    inapp?: string | undefined;
  };
}

export interface DashboardPreview {
  /** As it would be sent: GSM-7, with its parts; fits is false over the maximum. */
  sms?: { text: string; characters: number; parts: number; maxParts: number; fits: boolean };
  /** In the common layout: show it in an isolated iframe. */
  email?: { subject: string; html: string; text: string };
  inapp?: { title: string | null; body: string; link: string | null };
}

export interface DashboardSends {
  send(actor: AdminActor, body: DashboardSendRequest): Promise<SubmitResult>;
  preview(actor: AdminActor, body: DashboardPreviewRequest): Promise<DashboardPreview>;
}

export interface DashboardSendsDeps {
  pool: pg.Pool;
  notifications: NotificationService;
  /** SMS_MAX_PARTS, as the notification service has it. */
  smsMaxParts?: number;
}

interface SystemRow {
  id: string;
  name: string;
  display_name: string;
  institution_id: string;
  status: 'active' | 'suspended' | 'retired';
  email_logo_url: string | null;
  email_reply_to: string | null;
}

export function dashboardSends(deps: DashboardSendsDeps): DashboardSends {
  const smsMaxParts = deps.smsMaxParts ?? DEFAULT_SMS_MAX_PARTS;

  /** The system, if this person may send on its behalf. */
  async function systemFor(actor: AdminActor, systemId: string): Promise<SystemRow> {
    const { rows } = await deps.pool.query<SystemRow>(
      `SELECT id, name, display_name, institution_id, status, email_logo_url, email_reply_to
         FROM systems WHERE id = $1`,
      [systemId],
    );
    const system = rows[0];
    if (system === undefined) {
      throw new NotFoundError('Não existe nenhum sistema com este identificador.');
    }
    if (!isAdmin(actor) && system.institution_id !== actor.institutionId) {
      throw new ForbiddenError('Só pode enviar em nome dos sistemas da sua instituição.');
    }
    return system;
  }

  return {
    async send(actor, body) {
      // The API's request is the body without the system and the key.
      const { systemId, idempotencyKey, ...request } = body;
      const system = await systemFor(actor, systemId);
      if (system.status !== 'active') {
        throw new ConflictError(
          system.status === 'suspended'
            ? 'Este sistema está suspenso: não pode enviar notificações.'
            : 'Este sistema foi retirado: não pode enviar notificações.',
        );
      }
      return deps.notifications.submitFromDashboard({
        system: { systemId: system.id, systemName: system.name },
        // The person from their session: never from the request.
        sentBy: { sub: actor.sub, name: actor.name },
        idempotencyKey,
        request,
      });
    },

    async preview(actor, body) {
      const system = await systemFor(actor, body.systemId);
      const { text } = body;
      const preview: DashboardPreview = {};
      if (text.sms !== undefined) {
        const sms = toGsm7(text.sms);
        const { units, parts } = smsSize(sms);
        preview.sms = {
          text: sms,
          characters: units,
          parts,
          maxParts: smsMaxParts,
          fits: parts <= smsMaxParts,
        };
      }
      if (
        text.emailSubject !== undefined &&
        (text.emailText !== undefined || text.emailHtml !== undefined)
      ) {
        preview.email = layOutEmail({
          systemName: system.display_name,
          logoUrl: system.email_logo_url,
          hasReplyTo: system.email_reply_to !== null,
          subject: text.emailSubject,
          html: text.emailHtml ?? null,
          text: text.emailText ?? null,
        });
      }
      if (text.inapp !== undefined) {
        preview.inapp = { title: null, body: text.inapp, link: null };
      }
      return preview;
    },
  };
}
