/**
 * Accepting and reading notifications for State systems (ADR 0001).
 *
 * submit():
 *   1. Idempotency first: if the system already used this key, the original notification
 *      is returned (same request) or refused with 409 (another request). Nothing new is
 *      written or enqueued either way.
 *   2. The rules that need the database: senders assigned to the system (else its
 *      default; neither is a 400), the template owned by it and covering every channel.
 *      All problems come back in one 400. Then the content: an SMS longer than
 *      smsMaxParts parts is refused with 400, never truncated.
 *   3. One transaction: the notification, its content, one queued delivery per channel
 *      with its first event, and one queue job per delivery. Any failure rolls all of it
 *      back, the jobs included. A concurrent request with the same key that commits
 *      first wins; this one then answers as a repeat.
 *      An e-mail address on the suppression list (T3.3) is not sent to: its delivery is
 *      failed in the same transaction (queued -> failed, EMAIL_SUPPRESSED, with its
 *      webhook) and not enqueued. The other channels go ahead; the answer is still 202.
 *      The system's limits (T4.2, usage/limits.ts) are checked in the same transaction,
 *      under a lock per system, once the rows are written and before the jobs: over a
 *      limit, 429 and everything rolls back. A repeat (step 1, or a concurrent request
 *      with the same key) never reaches them, so it never counts.
 *
 * A group recipient (T6.2, inapp only) is checked before anything else is: the system must
 * have its Keycloak client (autentica_client_id, else 400), and the group's institution
 * must be its own or one the admin API granted it (else 403). Only the group is stored
 * (client, role, institution); the worker resolves its members when it delivers.
 *
 * The system is always the authenticated one (principal), never one from the request.
 *
 * submitFromDashboard() (T9.1, ADR 0011) is submit() for a person in the dashboard, on
 * behalf of a system the admin routes have already checked against their scope: the same
 * rules, limits and transaction, with origin dashboard and who sent it. Its idempotency
 * keys are kept apart from the system's own (prefix dashboard:), so a key the page picks
 * never meets one the system's integration used. It gets no webhook: the system did not
 * ask for it (webhooks/repository.ts).
 *
 * A confidential dashboard send (T9.2, ADR 0011) goes the same way, with three changes:
 *   - only its inbox content is rendered (the template must cover inapp); SMS and e-mail,
 *     if requested, carry the fixed notice (confidential/notice.ts), and the e-mail goes to
 *     the address Autentica holds (the dashboard looks it up, never the request);
 *   - its whole content, notice included, is sealed (AES-256-GCM under
 *     CONTENT_ENCRYPTION_KEY, confidential/content-cipher.ts) in the same transaction, bound
 *     to the notification's id: nothing of it is stored in clear;
 *   - it is purged after CONFIDENTIAL_RETENTION_DAYS instead of CONTENT_RETENTION_DAYS.
 * Without the key (or the inbox page's address) a confidential send is refused (503).
 */
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { HIGH_PRIORITY } from '../../channels/email/rate-budget.js';
import { gsm7Capacity, smsParts, smsSize, toGsm7 } from '../../channels/sms/gsm7.js';
import type { SystemPrincipal } from '../../auth/principal.js';
import { withTransaction } from '../../db/transaction.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
  type FieldError,
} from '../../http/errors.js';
import type { Logger } from '../../logging/logger.js';
import { aad, seal, type ContentKeyring } from '../confidential/content-cipher.js';
import { confidentialNotice } from '../confidential/notice.js';
import type { DeliveryQueue } from '../../queue/delivery-queue.js';
import type { DeliveryMetrics } from '../deliveries/metrics.js';
import type { DeliveryStateMachine, TransitionResult } from '../deliveries/state-machine.js';
import { DEFAULT_INAPP_LINK_DOMAINS, isAllowedInappLink } from '../inbox/links.js';
import { effectiveEmailSender, type SenderLookup } from '../senders/repository.js';
import { EMAIL_SUPPRESSED, type SuppressionLookup } from '../suppressions/repository.js';
import type { TemplateLookup } from '../templates/repository.js';
import type { LimitWarning, UsageLimits } from '../usage/limits.js';
import {
  templateChannels,
  type RenderedContent,
  type TemplateService,
} from '../templates/service.js';
import type { NewContent, NotificationRecord, NotificationRepository } from './repository.js';
import { requestHash } from './request-hash.js';
import type {
  Channel,
  NotificationAccepted,
  NotificationRequest,
  NotificationView,
} from './schemas.js';

export interface NotificationServiceDeps {
  pool: pg.Pool;
  notifications: NotificationRepository;
  senders: SenderLookup;
  templates: TemplateLookup;
  templateService: TemplateService;
  queue: DeliveryQueue;
  /** The e-mail suppression list (T3.3). */
  suppressions: SuppressionLookup;
  /** Fails a suppressed address's delivery at once, with its event and webhook. */
  stateMachine: DeliveryStateMachine;
  logger: Logger;
  /** Days the content is kept before the retention purge (T4.3). */
  contentRetentionDays: number;
  /** Most parts an SMS may take (SMS_MAX_PARTS); default DEFAULT_SMS_MAX_PARTS. */
  smsMaxParts?: number;
  /** Counts `queued` per channel (T4.4). */
  metrics?: DeliveryMetrics;
  /**
   * The limits per system (T4.2), on every request of a system (not on admin test sends,
   * which have their own). Always given in production; tests leave it out to send freely.
   */
  limits?: UsageLimits;
  /** INAPP_LINK_DOMAINS: where an in-app link may point (T6.1); default gov.st. */
  inappLinkDomains?: readonly string[];
  /**
   * Group recipients are configured (AUTENTICA_ADMIN_CLIENT_ID and _SECRET, T6.2): without
   * them the worker could not resolve a group, so a request to one is refused (400).
   */
  groupsEnabled?: boolean;
  /** CONTENT_ENCRYPTION_KEY and earlier keys (T9.2); null: no confidential sends (503). */
  contentKeyring?: ContentKeyring | null;
  /** Days a confidential message's content is kept (CONFIDENTIAL_RETENTION_DAYS). */
  confidentialRetentionDays?: number;
  /** The inbox page the confidential notice links to (FRONTEND_URL + INBOX_PAGE_PATH). */
  inboxPageUrl?: string | null;
}

/** The system a notification is accepted for: the caller, or the dashboard's choice. */
type SystemRef = Pick<SystemPrincipal, 'systemId' | 'systemName'>;

/** A send from the dashboard (T9.1). */
export interface DashboardSend {
  /** Already checked against the person's scope, and active. */
  system: SystemRef;
  /** Autentica sub and name of the person sending, from their session. */
  sentBy: { sub: string; name: string | null };
  /** The page's key for this message. */
  idempotencyKey: string;
  request: NotificationRequest;
  /**
   * A confidential message (T9.2): set exactly when the request asked for one. Called
   * after the idempotency check (a repeat never reaches it): checks the person in Autentica.
   */
  confidential?: (() => Promise<ConfidentialSend>) | null;
}

/** What a confidential send needs beyond the request, from the dashboard's checks. */
export interface ConfidentialSend {
  /** Named in the notice: "Tem uma nova mensagem de <sistema>". */
  systemDisplayName: string;
  /** The address Autentica holds for recipient.userId; null when e-mail is not requested. */
  recipientEmail: string | null;
}

/** Where a dashboard key is stored: apart from the system's own keys. */
export const DASHBOARD_KEY_PREFIX = 'dashboard:';

export interface SubmitResult {
  notification: NotificationAccepted;
  /** True when the key was already used for this same request: nothing new was done. */
  replayed: boolean;
}

export interface NotificationService {
  submit(
    principal: SystemPrincipal,
    idempotencyKey: string,
    request: NotificationRequest,
  ): Promise<SubmitResult>;
  get(principal: SystemPrincipal, id: string): Promise<NotificationView>;
  /** A person's send from the dashboard, on behalf of a system (T9.1). */
  submitFromDashboard(send: DashboardSend): Promise<SubmitResult>;
  /**
   * An admin test send (T4.1): one e-mail, already rendered, to the person's own address.
   * Stored and enqueued like any notification (is_test, never a webhook to the system).
   */
  submitTest(test: TestSend): Promise<NotificationAccepted>;
}

export interface TestSend {
  system: { id: string; name: string };
  /** Autentica sub of the person asking. */
  requestedBy: string;
  /** Their own e-mail, from their session. */
  email: string;
  /** The stored version rendered, or null for an unsaved draft. */
  templateVersionId: string | null;
  variables: Readonly<Record<string, unknown>>;
  content: { subject: string; text: string | null; html: string | null };
  /** Runs first in the transaction: the per-person daily limit. */
  beforeInsert?: (client: pg.PoolClient) => Promise<void>;
}

/** What the database rules settle: the sender per channel and the content to store. */
interface Plan {
  templateVersionId: string | null;
  smsSenderId: string | null;
  emailSenderId: string | null;
  /** The template is flagged high priority: its e-mail job jumps the queue. */
  highPriority: boolean;
  /** The SMS text's parts (GSM-7), when sms is requested. */
  smsParts: number | null;
  content: Omit<NewContent, 'retentionDays'>;
}

export const DEFAULT_SMS_MAX_PARTS = 3;

function fieldError(pointer: string, detail: string): FieldError {
  return { location: 'body', pointer, detail };
}

function toAccepted(record: NotificationRecord): NotificationAccepted {
  return {
    id: record.id,
    reference: record.reference,
    deliveries: record.deliveries.map(({ channel, status }) => ({ channel, status })),
  };
}

/** The group stored with a notification (T6.2). */
interface StoredGroup {
  clientId: string;
  role: string;
  institutionId: string;
}

function iso(date: Date | null): string | null {
  return date === null ? null : date.toISOString();
}

function toView(record: NotificationRecord): NotificationView {
  return {
    id: record.id,
    reference: record.reference,
    createdAt: record.createdAt.toISOString(),
    template: record.template,
    deliveries: record.deliveries.map((d) => ({
      channel: d.channel,
      status: d.status,
      attempts: d.attempts,
      smsParts: d.smsParts,
      lastError: d.lastError,
      recipients: d.recipientCount,
      createdAt: d.createdAt.toISOString(),
      sentAt: iso(d.sentAt),
      deliveredAt: iso(d.deliveredAt),
      failedAt: iso(d.failedAt),
      updatedAt: d.updatedAt.toISOString(),
    })),
  };
}

export function notificationService(deps: NotificationServiceDeps): NotificationService {
  const { notifications, senders, templates, templateService, queue, logger } = deps;
  const smsMaxParts = deps.smsMaxParts ?? DEFAULT_SMS_MAX_PARTS;
  const inappLinkDomains = deps.inappLinkDomains ?? DEFAULT_INAPP_LINK_DOMAINS;
  const confidentialRetentionDays = Math.min(
    deps.confidentialRetentionDays ?? deps.contentRetentionDays,
    deps.contentRetentionDays,
  );

  /** 400 for an SMS text (already GSM-7) longer than smsMaxParts. */
  function checkSmsLength(text: string, pointer: string, source: string): void {
    const { units, parts } = smsSize(text);
    if (parts <= smsMaxParts) return;
    const limit = gsm7Capacity(smsMaxParts);
    throw new ValidationError([
      fieldError(
        pointer,
        `${source} tem ${String(units)} caracteres e ocuparia ${String(parts)} SMS; o máximo ` +
          `é ${String(smsMaxParts)} ${smsMaxParts === 1 ? 'SMS' : 'SMS concatenadas'} ` +
          `(${String(limit)} caracteres, sem acentos). Encurte o texto: não é cortado.`,
      ),
    ]);
  }

  /**
   * The group the system may send to, or 400/403 (T6.2). The client is always the
   * system's own (never from the request); the institution defaults to the system's.
   */
  async function authorizeGroup(
    principal: SystemRef,
    group: NonNullable<NotificationRequest['recipient']['group']>,
  ): Promise<StoredGroup> {
    if (deps.groupsEnabled !== true) {
      throw new ValidationError([
        fieldError(
          '/recipient/group',
          'O envio a grupos não está configurado neste Avisa: falta a ligação ao Autentica.',
        ),
      ]);
    }
    const settings = await notifications.findGroupSettings(principal.systemId);
    if (settings?.autenticaClientId == null) {
      throw new ValidationError([
        fieldError(
          '/recipient/group',
          'Este sistema não está ligado a um cliente do Autentica, por isso não pode enviar a ' +
            'grupos. Peça à administração do Avisa que indique o cliente do sistema ' +
            '(autenticaClientId).',
        ),
      ]);
    }
    const institutionId = group.institutionId ?? settings.institutionId;
    if (
      institutionId !== settings.institutionId &&
      !settings.groupInstitutionIds.includes(institutionId)
    ) {
      throw new ForbiddenError(
        `Este sistema só pode enviar a grupos da sua instituição (${settings.institutionId}). ` +
          `Para enviar às pessoas da instituição ${institutionId}, peça autorização à ` +
          'administração do Avisa.',
      );
    }
    return { clientId: settings.autenticaClientId, role: group.role, institutionId };
  }

  /** The original notification for a key already used, or 409 for another request. */
  async function repeat(
    principal: SystemRef,
    match: { id: string; requestHash: string },
    hash: string,
  ): Promise<SubmitResult> {
    if (match.requestHash !== hash) {
      throw new ConflictError(
        'Esta chave de idempotência (Idempotency-Key) já foi usada por este sistema para um ' +
          'pedido diferente. Use uma chave nova para cada notificação.',
      );
    }
    const record = await notifications.findForSystem(principal.systemId, match.id);
    if (record === null) throw new Error(`notification ${match.id} vanished`);
    // The key itself is the caller's text: it is not logged.
    logger.info('notification request repeated', {
      notificationId: record.id,
      system: principal.systemName,
    });
    return { notification: toAccepted(record), replayed: true };
  }

  async function resolveSmsSender(
    systemId: string,
    requested: string | undefined,
    errors: FieldError[],
  ): Promise<string | null> {
    if (requested !== undefined) {
      const assigned = await senders.findAssignedSmsSender(systemId, requested);
      if (assigned === null) {
        errors.push(
          fieldError(
            '/senders/sms',
            `O remetente SMS «${requested}» não está atribuído a este sistema.`,
          ),
        );
        return null;
      }
      if (!assigned.active) {
        errors.push(fieldError('/senders/sms', `O remetente SMS «${requested}» está desativado.`));
        return null;
      }
      return assigned.id;
    }
    const fallback = await senders.findDefaultSmsSender(systemId);
    if (!fallback?.active) {
      errors.push(
        fieldError(
          '/senders/sms',
          'Este sistema não tem um remetente SMS predefinido ativo: indique um em senders.sms.',
        ),
      );
      return null;
    }
    return fallback.id;
  }

  /**
   * The system's own sender, else its institution's, else Avisa's global default (which
   * any system may also name). Null without an error only when none is set at all: the
   * worker then uses SMTP_DEFAULT_FROM.
   */
  async function resolveEmailSender(
    systemId: string,
    requested: string | undefined,
    errors: FieldError[],
  ): Promise<string | null> {
    const { override, institutionDefault, globalDefault } =
      await senders.findEmailSenderOptions(systemId);
    const own = [override, institutionDefault, globalDefault];
    if (requested !== undefined) {
      const match = own.find((sender) => sender?.name === requested);
      if (match == null) {
        errors.push(
          fieldError(
            '/senders/email',
            `O endereço «${requested}» não está atribuído a este sistema nem à sua instituição, ` +
              'nem é o remetente geral do Avisa.',
          ),
        );
        return null;
      }
      if (!match.active) {
        errors.push(fieldError('/senders/email', `O endereço «${requested}» está desativado.`));
        return null;
      }
      return match.id;
    }
    return effectiveEmailSender({ override, institutionDefault, globalDefault })?.sender.id ?? null;
  }

  async function plan(
    principal: SystemRef,
    request: NotificationRequest,
    confidential: ConfidentialSend | null = null,
  ): Promise<Plan> {
    const { systemId } = principal;
    const channels = new Set<Channel>(request.channels);
    // A confidential message's content goes only to the inbox: only that is rendered.
    const contentChannels = confidential === null ? channels : new Set<Channel>(['inapp']);
    const errors: FieldError[] = [];

    const smsSenderId = channels.has('sms')
      ? await resolveSmsSender(systemId, request.senders?.sms, errors)
      : null;
    const emailSenderId = channels.has('email')
      ? await resolveEmailSender(systemId, request.senders?.email, errors)
      : null;

    let rendered: RenderedContent;
    let templateVersionId: string | null = null;
    let highPriority = false;
    if (request.template !== undefined) {
      const { key, version } = request.template;
      const template = await templates.findVersion(systemId, key, version);
      if (template === null) {
        errors.push(
          fieldError(
            '/template',
            version === undefined
              ? `Este sistema não tem nenhum modelo «${key}».`
              : `Este sistema não tem o modelo «${key}» na versão ${String(version)}.`,
          ),
        );
      } else if (!template.active) {
        errors.push(fieldError('/template/key', `O modelo «${key}» está desativado.`));
      } else {
        const supported = templateChannels(template);
        request.channels.forEach((channel, index) => {
          if (contentChannels.has(channel) && !supported.has(channel)) {
            errors.push(
              fieldError(
                `/channels/${String(index)}`,
                `O modelo «${key}» (versão ${String(template.version)}) não tem conteúdo para o canal ${channel}.`,
              ),
            );
          }
        });
      }
      if (errors.length > 0 || template === null) throw new ValidationError(errors);
      templateVersionId = template.id;
      highPriority = template.highPriority;
      rendered = await templateService.render(template, request.variables ?? {}, [
        ...contentChannels,
      ]);
      if (rendered.sms !== undefined) {
        checkSmsLength(
          rendered.sms.text,
          '/template',
          `O texto SMS do modelo «${key}», com estas variáveis,`,
        );
      }
      const link = rendered.inapp?.link ?? null;
      if (link !== null && !isAllowedInappLink(link, inappLinkDomains)) {
        throw new ValidationError([
          fieldError(
            '/template',
            `O link da notificação na aplicação do modelo «${key}», com estas variáveis, tem ` +
              `de ser um endereço https num destes domínios: ${inappLinkDomains.join(', ')}.`,
          ),
        ]);
      }
    } else {
      if (errors.length > 0) throw new ValidationError(errors);
      // The schema guarantees text, and the content of each requested channel.
      const text = request.text ?? {};
      rendered = {};
      if (channels.has('sms') && text.sms !== undefined) {
        // Ready text goes through GSM-7 too: what is stored is what will be sent.
        const sms = toGsm7(text.sms);
        checkSmsLength(sms, '/text/sms', 'O texto SMS');
        rendered.sms = { text: sms, parts: smsParts(sms) };
      }
      if (channels.has('email') && text.emailSubject !== undefined) {
        rendered.email = {
          subject: text.emailSubject,
          text: text.emailText ?? null,
          html: text.emailHtml ?? null,
        };
      }
      if (channels.has('inapp') && text.inapp !== undefined) {
        rendered.inapp = { title: text.inappTitle ?? null, body: text.inapp, link: null };
      }
    }

    if (confidential !== null) {
      // The fixed notice in place of SMS and e-mail content (never the message itself).
      const inboxUrl = deps.inboxPageUrl;
      if (inboxUrl == null) throw new Error('a confidential send without the inbox page URL');
      const notice = confidentialNotice(confidential.systemDisplayName, inboxUrl);
      delete rendered.sms;
      delete rendered.email;
      if (channels.has('sms')) {
        const sms = toGsm7(notice.sms);
        checkSmsLength(sms, '/channels', 'O aviso SMS de uma mensagem confidencial');
        rendered.sms = { text: sms, parts: smsParts(sms) };
      }
      if (channels.has('email')) {
        rendered.email = { subject: notice.email.subject, text: notice.email.text, html: null };
      }
    }

    return {
      templateVersionId,
      smsSenderId,
      emailSenderId,
      highPriority,
      smsParts: rendered.sms?.parts ?? null,
      content: {
        variables: request.template === undefined ? null : { ...(request.variables ?? {}) },
        smsText: rendered.sms?.text ?? null,
        emailSubject: rendered.email?.subject ?? null,
        emailText: rendered.email?.text ?? null,
        emailHtml: rendered.email?.html ?? null,
        inappTitle: rendered.inapp?.title ?? null,
        inappBody: rendered.inapp?.body ?? null,
        inappLink: rendered.inapp?.link ?? null,
      },
    };
  }

  interface Acceptance {
    systemId: string;
    systemName: string;
    idempotencyKey: string;
    hash: string;
    reference: string | null;
    channels: Channel[];
    recipient: { phone: string | null; email: string | null; userId: string | null };
    /** A group recipient (T6.2): stored instead of the members. */
    group?: StoredGroup | null;
    callbackUrl: string | null;
    accepted: Plan;
    /** A test send from the admin panel: who asked for it. */
    testRequestedBy: string | null;
    /** A send from the dashboard (T9.1): who sent it. */
    sentBy?: { sub: string; name: string | null } | null;
    /** A confidential message (T9.2): its content is sealed, and purged sooner. */
    confidential?: boolean;
    /** Runs first in the transaction (the test-send limit). */
    beforeInsert?: (client: pg.PoolClient) => Promise<void>;
    /** Check the system's limits (T4.2): a system's own request. */
    limited: boolean;
  }

  /**
   * Step 3 of submit(): the rows and the jobs, in one transaction. null when the same
   * idempotency key committed meanwhile.
   */
  async function store(input: Acceptance) {
    const { channels, recipient, accepted } = input;
    const suppressed =
      channels.includes('email') &&
      recipient.email !== null &&
      (await deps.suppressions.isSuppressed(recipient.email));
    const failedAtOnce: TransitionResult[] = [];
    const limits = input.limited ? deps.limits : undefined;
    let warnings: LimitWarning[] = [];
    // Only the recipients of the requested channels are kept.
    const kept = {
      phone: channels.includes('sms') ? recipient.phone : null,
      email: channels.includes('email') ? recipient.email : null,
      userId: channels.includes('inapp') ? recipient.userId : null,
    };
    const group = channels.includes('inapp') ? (input.group ?? null) : null;

    const stored = await withTransaction(deps.pool, async (client) => {
      await limits?.lock(client, input.systemId);
      await input.beforeInsert?.(client);
      const notificationId = await notifications.insertNotification(client, {
        systemId: input.systemId,
        idempotencyKey: input.idempotencyKey,
        requestHash: input.hash,
        reference: input.reference,
        recipientPhone: kept.phone,
        recipientEmail: kept.email,
        recipientUserId: kept.userId,
        recipientGroup: group,
        templateVersionId: accepted.templateVersionId,
        callbackUrl: input.callbackUrl,
        testRequestedBy: input.testRequestedBy,
        sentBy: input.sentBy ?? null,
        confidential: input.confidential === true,
      });
      if (notificationId === null) return null; // the same key committed meanwhile

      if (input.confidential === true) {
        const keyring = deps.contentKeyring;
        if (keyring == null) throw new Error('a confidential send without CONTENT_ENCRYPTION_KEY');
        // Bound to this notification: the ciphertext opens nowhere else.
        await notifications.insertSealedContent(
          client,
          notificationId,
          seal(keyring, aad.notification(notificationId), accepted.content),
          confidentialRetentionDays,
        );
      } else {
        await notifications.insertContent(client, notificationId, {
          ...accepted.content,
          retentionDays: deps.contentRetentionDays,
        });
      }
      const deliveries = await notifications.insertQueuedDeliveries(
        client,
        notificationId,
        channels.map((channel) => ({
          channel,
          smsSenderId: channel === 'sms' ? accepted.smsSenderId : null,
          emailSenderId: channel === 'email' ? accepted.emailSenderId : null,
          smsParts: channel === 'sms' ? accepted.smsParts : null,
        })),
      );
      for (const delivery of deliveries) {
        if (!suppressed || delivery.channel !== 'email') continue;
        const result = await deps.stateMachine.transitionIn(client, {
          deliveryId: delivery.id,
          to: 'failed',
          errorCode: EMAIL_SUPPRESSED,
        });
        if (result.kind !== 'applied') {
          throw new Error(`could not fail the suppressed delivery ${delivery.id}: ${result.kind}`);
        }
        failedAtOnce.push(result);
        delivery.status = 'failed';
      }
      if (limits !== undefined) {
        const queued = deliveries.filter((delivery) => delivery.status === 'queued');
        warnings = await limits.check(client, {
          systemId: input.systemId,
          notificationId,
          recipient: kept,
          smsParts: queued.some((d) => d.channel === 'sms') ? (accepted.smsParts ?? 1) : 0,
          emails: queued.filter((d) => d.channel === 'email').length,
        });
      }
      // Called even with no job: it refuses (503) while the queue is down, as for any request.
      await queue.enqueue(
        client,
        deliveries
          .filter((delivery) => delivery.status === 'queued')
          .map((delivery) => ({
            deliveryId: delivery.id,
            notificationId,
            channel: delivery.channel,
            // Only the e-mail job jumps the queue; the rate gate lives on that channel.
            ...(delivery.channel === 'email' && accepted.highPriority
              ? { priority: HIGH_PRIORITY }
              : {}),
          })),
      );
      return { notificationId, deliveries };
    });
    if (stored === null) return null;

    for (const delivery of stored.deliveries) deps.metrics?.increment(delivery.channel, 'queued');
    deps.stateMachine.publish(failedAtOnce);
    limits?.report({ id: input.systemId, name: input.systemName }, warnings);
    return { ...stored, suppressed };
  }

  /**
   * submit() and submitFromDashboard(): sentBy is null for a system's own request;
   * confidential is set only for a confidential dashboard send (T9.2).
   */
  async function accept(
    system: SystemRef,
    idempotencyKey: string,
    request: NotificationRequest,
    sentBy: DashboardSend['sentBy'] | null,
    resolveConfidential: (() => Promise<ConfidentialSend>) | null = null,
  ): Promise<SubmitResult> {
    const { systemId } = system;
    // A confidential request is another request than the same one in clear.
    const hash = requestHash(
      resolveConfidential === null
        ? request
        : ({ ...request, confidential: true } as NotificationRequest),
    );

    const existing = await notifications.findByIdempotencyKey(systemId, idempotencyKey);
    if (existing !== null) return repeat(system, existing, hash);

    let confidential: ConfidentialSend | null = null;
    if (resolveConfidential !== null) {
      if (deps.contentKeyring == null || deps.inboxPageUrl == null) {
        throw new ServiceUnavailableError(
          'As mensagens confidenciais não estão configuradas neste Avisa: falta a chave de ' +
            'cifra do conteúdo (CONTENT_ENCRYPTION_KEY) ou o endereço da caixa.',
        );
      }
      confidential = await resolveConfidential();
    }
    const group =
      request.recipient.group === undefined
        ? null
        : await authorizeGroup(system, request.recipient.group);
    const accepted = await plan(system, request, confidential);
    const channels = [...new Set(request.channels)];
    const stored = await store({
      systemId,
      systemName: system.systemName,
      idempotencyKey,
      hash,
      reference: request.reference ?? null,
      channels,
      recipient: {
        phone: request.recipient.phone ?? null,
        // A confidential notice goes to the address Autentica holds, never a typed one.
        email:
          confidential === null ? (request.recipient.email ?? null) : confidential.recipientEmail,
        userId: request.recipient.userId ?? null,
      },
      group,
      callbackUrl: request.callbackUrl ?? null,
      accepted,
      testRequestedBy: null,
      sentBy,
      confidential: confidential !== null,
      limited: true,
    });

    if (stored === null) {
      const winner = await notifications.findByIdempotencyKey(systemId, idempotencyKey);
      if (winner === null) throw new Error('idempotency key conflict without a notification');
      return repeat(system, winner, hash);
    }

    logger.info('notification accepted', {
      notificationId: stored.notificationId,
      system: system.systemName,
      channels,
      template: request.template?.key ?? null,
      // The role and institution only: never who is in the group.
      ...(group === null ? {} : { group: { role: group.role, institution: group.institutionId } }),
      ...(stored.suppressed ? { suppressed: ['email'] } : {}),
      // Who sent it from the dashboard: their Autentica sub, never their name.
      ...(sentBy === null ? {} : { origin: 'dashboard', sentBy: sentBy.sub }),
      ...(confidential === null ? {} : { confidential: true }),
    });
    return {
      notification: {
        id: stored.notificationId,
        reference: request.reference ?? null,
        deliveries: stored.deliveries.map(({ channel, status }) => ({ channel, status })),
      },
      replayed: false,
    };
  }

  return {
    submit(principal, idempotencyKey, request) {
      return accept(principal, idempotencyKey, request, null);
    },

    submitFromDashboard(send) {
      return accept(
        send.system,
        `${DASHBOARD_KEY_PREFIX}${send.idempotencyKey}`,
        send.request,
        send.sentBy,
        send.confidential ?? null,
      );
    },

    async submitTest(test) {
      const errors: FieldError[] = [];
      const emailSenderId = await resolveEmailSender(test.system.id, undefined, errors);
      if (errors.length > 0) throw new ValidationError(errors);
      const id = randomUUID();
      const stored = await store({
        systemId: test.system.id,
        systemName: test.system.name,
        idempotencyKey: `admin-test-${id}`,
        hash: createHash('sha256').update(id).digest('hex'),
        reference: null,
        channels: ['email'],
        recipient: { phone: null, email: test.email, userId: null },
        callbackUrl: null,
        accepted: {
          templateVersionId: test.templateVersionId,
          smsSenderId: null,
          emailSenderId,
          // A test send from the admin panel keeps normal priority.
          highPriority: false,
          smsParts: null,
          content: {
            variables: { ...test.variables },
            smsText: null,
            emailSubject: test.content.subject,
            emailText: test.content.text,
            emailHtml: test.content.html,
            inappTitle: null,
            inappBody: null,
            inappLink: null,
          },
        },
        testRequestedBy: test.requestedBy,
        beforeInsert: test.beforeInsert,
        limited: false,
      });
      if (stored === null) throw new Error('a fresh idempotency key was already used');
      logger.info('notification accepted', {
        notificationId: stored.notificationId,
        system: test.system.name,
        channels: ['email'],
        test: true,
        ...(stored.suppressed ? { suppressed: ['email'] } : {}),
      });
      return {
        id: stored.notificationId,
        reference: null,
        deliveries: stored.deliveries.map(({ channel, status }) => ({ channel, status })),
      };
    },

    async get(principal, id) {
      const record = await notifications.findForSystem(principal.systemId, id);
      // Another system's notification is "not found", never "forbidden": no hint it exists.
      if (record === null) {
        throw new NotFoundError('Não existe nenhuma notificação com este identificador.');
      }
      return toView(record);
    },
  };
}
