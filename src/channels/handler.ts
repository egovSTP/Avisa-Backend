/**
 * ChannelHandler: how a worker hands one delivery to its provider (Unitel for SMS, SMTP
 * for e-mail, the inbox for in-app). The worker owns everything else: the lock on the
 * delivery, attempts and retries, the state machine and its events.
 *
 * A handler reports what the provider said, and nothing more optimistic (CLAUDE.md,
 * rule 3): 'sent' when the provider accepted the message, 'delivered' only with proof of
 * delivery, 'failed' for a refusal that will not change on a retry, 'retry' for anything
 * that might (throttling, 5xx, timeouts). An exception counts as 'retry'.
 *
 * 'throttled' is a refusal for the provider's own rate cap (SiteGround's hourly e-mail
 * limit): the message is fine, the provider is full. The worker leaves the delivery queued
 * with no attempt counted, records the error code, and throws DeliveryThrottledError so the
 * job runs again later; it never turns into 'failed', even on the last run. Only the e-mail
 * loop of T3.2 treats it specially: the sms and in-app workers would see the thrown error
 * as an ordinary retry (acceptable, their handlers never return it).
 *
 * Ambiguous answers (the provider may have taken the message, e.g. a timeout after the
 * request was sent) are 'retry' with `ambiguous: true`, so the worker never resends
 * blindly:
 * - With a providerRef, the worker stores it and the next run calls poll() instead of
 *   send(). Without poll(), the delivery stays queued with its reference and the last
 *   error AWAITING_DELIVERY_REPORT until a delivery report (T2.3) settles it.
 * - Without a providerRef, the worker counts it in ambiguousAttempts and runs the job
 *   again; the handler decides from that count whether it may send again.
 * - On the last attempt, an ambiguous answer or one with a providerRef is not turned into
 *   'failed' (the message may have gone): it is left for a delivery report.
 *
 * The inbox (in-app) is not a remote provider: its handler writes the inbox item with the
 * delivery's own transaction (SendOptions.db) and answers 'delivered', so the item and the
 * transition commit together (T6.1). What must wait for the commit (the inbox.created
 * event) goes in HandlerResult.afterCommit.
 *
 * Unitel: src/channels/sms/unitel-handler.ts. SMTP: src/channels/email/smtp-handler.ts.
 * Inbox: src/channels/inapp/inbox-handler.ts. Fakes in src/channels/fake.ts, for tests and
 * when a provider is not configured.
 */
import type pg from 'pg';
import type { DeliveryChannel } from '../queue/delivery-queue.js';

/** What a handler needs to send one delivery. Personal data: never log it. */
export interface DeliveryToSend {
  deliveryId: string;
  notificationId: string;
  channel: DeliveryChannel;
  systemId: string;
  /** Shown to people: the e-mail sender name ("GovPay <noreply@avisa.gov.st>"). */
  systemDisplayName: string;
  /** The system's Reply-To for e-mail, if it has one. */
  systemEmailReplyTo: string | null;
  /** https address of the system's logo, shown in the e-mail layout (T3.3). */
  systemEmailLogoUrl: string | null;
  /** Provider attempts already made (before this one). */
  attempts: number;
  /** Set when an earlier attempt was accepted but not confirmed: poll, do not resend. */
  providerReference: string | null;
  /**
   * A number Avisa gives the provider for this delivery (decimal digits): unique, and the
   * same on every attempt. Unitel's SerialNo.
   */
  providerSerial: string;
  /** Earlier attempts whose outcome was ambiguous (the provider may have the message). */
  ambiguousAttempts: number;
  /** The notification's template is flagged high priority (false for raw text). */
  highPriority: boolean;
  /**
   * A confidential message (T9.2): content below is already opened by the processor. SMS
   * and e-mail hold only the fixed notice; the inbox seals the item again (inbox-handler).
   */
  confidential: boolean;
  recipient: {
    phone: string | null;
    email: string | null;
    userId: string | null;
    /**
     * A group recipient (T6.2, inapp only): the Keycloak client, its role and the
     * institution, as stored when the notification was accepted. Never the members.
     */
    group?: { clientId: string; role: string; institutionId: string } | null;
  };
  smsSenderId: string | null;
  /** The SMS Sender ID itself (sms_senders.name), e.g. GOV.ST. */
  smsSenderName: string | null;
  emailSenderId: string | null;
  /**
   * The e-mail sender chosen when the notification was accepted (the system's own, else
   * its institution's, else Avisa's default from settings): its address and SMTP
   * credential reference. Null only if none was set: SMTP_DEFAULT_FROM then.
   */
  emailSender: { address: string; credentialRef: string } | null;
  content: {
    smsText: string | null;
    emailSubject: string | null;
    emailText: string | null;
    emailHtml: string | null;
    inappTitle: string | null;
    inappBody: string | null;
    inappLink: string | null;
  };
}

export type HandlerOutcome = 'sent' | 'delivered' | 'retry' | 'failed' | 'throttled';

export interface HandlerResult {
  outcome: HandlerOutcome;
  /** The provider's message reference: reused on retries, matched by delivery reports. */
  providerRef?: string;
  /** Short and stable, e.g. UNITEL_INVALID_NUMBER or SMTP_550. Never content or recipient. */
  errorCode?: string;
  /** The provider's raw status, stored on the delivery event. */
  providerStatus?: string;
  /** SMS parts billed (sms only). */
  parts?: number;
  /** With 'retry' only: the provider may have taken this attempt (see the top of the file). */
  ambiguous?: boolean;
  /**
   * Runs once the outcome is committed, and only if its transition was applied: what must
   * not be seen before the commit (the inbox.created event). Must not throw.
   */
  afterCommit?: () => void;
}

export interface SendOptions {
  /** Aborted when pg-boss gives up on the job (expiry): stop and return. */
  signal: AbortSignal;
  /**
   * The delivery's transaction, which holds its lock and records the outcome: what a
   * handler writes with it commits or rolls back with the transition. Set by the processor.
   */
  db?: pg.PoolClient;
}

export interface ChannelHandler {
  readonly channel: DeliveryChannel;
  send(delivery: DeliveryToSend, options: SendOptions): Promise<HandlerResult>;
  /**
   * Asks the provider where a message it already accepted stands (T2.3), instead of
   * sending it again. Without it, such a delivery waits for a delivery report.
   */
  poll?(delivery: DeliveryToSend, options: SendOptions): Promise<HandlerResult>;
}

export type ChannelHandlers = Partial<Record<DeliveryChannel, ChannelHandler>>;
