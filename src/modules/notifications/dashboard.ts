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
 * A confidential send (T9.2) needs its person in Autentica: found by id through the
 * Keycloak Admin client, enabled, and (for a manager) of their institution, by the rule the
 * people lookup applies; anyone else is "not found" (404). The notice e-mail goes to the
 * address Autentica holds for them; without one, e-mail cannot be chosen (400).
 *
 * preview() renders free text per channel as it would arrive: the SMS in GSM-7 with its
 * parts, the e-mail in the common layout with the system's name and logo, the in-app item.
 * For a confidential message, SMS and e-mail are the fixed notice Avisa would send, with
 * the link to the inbox page, whatever text came for them.
 */
import type pg from 'pg';
import { layOutEmail } from '../../channels/email/message.js';
import { smsSize, toGsm7 } from '../../channels/sms/gsm7.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from '../../http/errors.js';
import type { Logger } from '../../logging/logger.js';
import { isAdmin, type AdminActor } from '../admin/access.js';
import {
  KeycloakAdminError,
  type KeycloakPeopleApi,
  type KeycloakPerson,
} from '../groups/keycloak-admin.js';
import { confidentialNotice } from '../confidential/notice.js';
import { userBelongsToInstitution } from '../groups/membership.js';
import type { DashboardSendRequest } from './schemas.js';
import {
  DEFAULT_SMS_MAX_PARTS,
  type ConfidentialSend,
  type NotificationService,
  type SubmitResult,
} from './service.js';

export interface DashboardPreviewRequest {
  systemId: string;
  confidential?: boolean | undefined;
  text: {
    sms?: string | undefined;
    emailSubject?: string | undefined;
    emailHtml?: string | undefined;
    emailText?: string | undefined;
    inapp?: string | undefined;
    inappTitle?: string | undefined;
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
  /**
   * People in Autentica, for confidential sends (T9.2). Null when AUTENTICA_ADMIN_CLIENT_ID
   * is not set: a confidential send is then a 503.
   */
  directory?: KeycloakPeopleApi | null;
  /** AUTENTICA_INSTITUTION_ATTRIBUTE: which people a manager may reach. */
  institutionAttribute?: string;
  /** The inbox page a confidential notice links to (FRONTEND_URL + INBOX_PAGE_PATH). */
  inboxPageUrl?: string | null;
  logger?: Logger;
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

  /** A confidential message's person, checked in Autentica, and their address there. */
  async function confidentialFor(
    actor: AdminActor,
    system: SystemRow,
    body: DashboardSendRequest,
  ): Promise<ConfidentialSend> {
    const directory = deps.directory ?? null;
    const userId = body.recipient.userId;
    if (directory === null || userId === undefined) {
      throw new ServiceUnavailableError(
        'As mensagens confidenciais não estão disponíveis neste Avisa: falta a ligação ao ' +
          'Autentica.',
      );
    }
    let person: KeycloakPerson | null;
    try {
      person = await directory.userById(userId);
    } catch (error) {
      if (!(error instanceof KeycloakAdminError)) throw error;
      deps.logger?.warn('confidential send: Autentica lookup failed', {
        actor: actor.sub,
        reason: error.reason,
      });
      throw new ServiceUnavailableError(
        'Não foi possível consultar o Autentica. Tente de novo dentro de momentos.',
        { cause: error },
      );
    }
    const reachable =
      person?.enabled === true &&
      (isAdmin(actor) ||
        userBelongsToInstitution(
          person,
          actor.institutionId,
          deps.institutionAttribute ?? 'institutionId',
        ));
    if (person === null || !reachable) {
      throw new NotFoundError('Não há nenhuma pessoa ativa no Autentica com este identificador.');
    }
    let recipientEmail: string | null = null;
    if (body.channels.includes('email')) {
      recipientEmail = person.email?.toLowerCase() ?? null;
      if (recipientEmail === null || !/^[^\s@]+@[^\s@]+$/.test(recipientEmail)) {
        throw new ValidationError([
          {
            location: 'body',
            pointer: '/channels',
            detail:
              'Esta pessoa não tem e-mail no Autentica: o aviso não pode ir por e-mail. ' +
              'Retire o canal email.',
          },
        ]);
      }
    }
    return { systemDisplayName: system.display_name, recipientEmail };
  }

  return {
    async send(actor, body) {
      // The API's request is the body without the system, the key and the flag.
      const { systemId, idempotencyKey, confidential, ...request } = body;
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
        confidential: confidential === true ? () => confidentialFor(actor, system, body) : null,
      });
    },

    async preview(actor, body) {
      const system = await systemFor(actor, body.systemId);
      let { text } = body;
      if (body.confidential === true) {
        const inboxUrl = deps.inboxPageUrl ?? null;
        if (inboxUrl === null) {
          throw new ServiceUnavailableError(
            'As mensagens confidenciais não estão disponíveis neste momento.',
          );
        }
        const notice = confidentialNotice(system.display_name, inboxUrl);
        text = {
          ...text,
          sms: notice.sms,
          emailSubject: notice.email.subject,
          emailText: notice.email.text,
          emailHtml: undefined,
        };
      }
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
        preview.inapp = { title: text.inappTitle ?? null, body: text.inapp, link: null };
      }
      return preview;
    },
  };
}
