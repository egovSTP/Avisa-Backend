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
 * Fakes in src/channels/fake.ts until T2.1 (Unitel), T2.4 (SMTP) and T3.1 (inbox).
 */
import type { DeliveryChannel } from '../queue/delivery-queue.js';

/** What a handler needs to send one delivery. Personal data: never log it. */
export interface DeliveryToSend {
  deliveryId: string;
  notificationId: string;
  channel: DeliveryChannel;
  systemId: string;
  /** Provider attempts already made (before this one). */
  attempts: number;
  /** Set when an earlier attempt was accepted but not confirmed: poll, do not resend. */
  providerReference: string | null;
  recipient: { phone: string | null; email: string | null; userId: string | null };
  smsSenderId: string | null;
  emailSenderId: string | null;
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

export type HandlerOutcome = 'sent' | 'delivered' | 'retry' | 'failed';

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
}

export interface SendOptions {
  /** Aborted when pg-boss gives up on the job (expiry): stop and return. */
  signal: AbortSignal;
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
