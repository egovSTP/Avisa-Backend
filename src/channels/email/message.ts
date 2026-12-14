/**
 * The e-mail as it goes out (T3.1), built from a delivery: who it is from, both parts,
 * its Message-ID and Avisa's headers. Pure: no SMTP here.
 *
 * - From: "<System display name> <address>", where the address is the sender chosen when
 *   the notification was accepted (the system's own, else its institution's, else Avisa's
 *   default from the settings table); SMTP_DEFAULT_FROM only if none was set at all. Reply-To: the system's, if it has one.
 * - Always an HTML and a text part: the text is made from the HTML when the template or
 *   request has none, and the HTML from the text the other way round. Both are then put
 *   in the common layout (layout.ts, T3.3): the system's name and logo, Avisa's footer.
 * - Return-Path (the SMTP envelope sender): the bounces mailbox (SMTP_RETURN_PATH,
 *   bounces@avisa.gov.st), so that bounces reach the mailbox the bounce job reads (T3.3)
 *   and not the sender's. Null means the sender's own address.
 * - Message-ID <delivery id>@<domain>: on Avisa's domain, and the same on every attempt
 *   of the delivery, so a resend after a dropped connection is recognisable as the same
 *   message (CLAUDE.md, rule 4). It is the delivery's provider reference once accepted.
 * - Auto-Submitted: auto-generated (RFC 3834) and X-Auto-Response-Suppress, so that
 *   out-of-office replies are not sent back; X-Avisa-Notification: <notification id>,
 *   for support and for matching bounces (T3.3).
 */
import { convert } from 'html-to-text';
import { DEFAULT_CREDENTIAL_REF } from '../../config/smtp.js';
import type { DeliveryToSend } from '../handler.js';
import { escapeHtml } from './html.js';
import { renderEmailLayout } from './layout.js';

export interface EmailOptions {
  defaultFrom: string;
  messageIdDomain: string;
  /** The SMTP envelope sender (Return-Path); null or absent: the From address. */
  returnPath?: string | null;
}

export interface OutgoingEmail {
  /** The SMTP login to send with (DEFAULT_CREDENTIAL_REF or the sender's own). */
  credentialRef: string;
  from: { name: string; address: string };
  to: string;
  replyTo?: string;
  /** The SMTP envelope sender (MAIL FROM), where bounces go. */
  envelopeFrom: string;
  subject: string;
  html: string;
  text: string;
  /** With its angle brackets: <id@domain>. */
  messageId: string;
  headers: Record<string, string>;
}

/** A display name on one line, without the control characters a header cannot carry. */
function displayName(name: string): string {
  return name
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** An HTML fragment: paragraphs at blank lines, <br> at single line breaks; all escaped. */
export function textToHtml(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p !== '')
    .map((p) => `<p style="margin:0 0 16px">${escapeHtml(p).replace(/\n/g, '<br>\n')}</p>`)
    .join('\n');
}

/** Readable plain text of an HTML body: links as "text [url]", no images. */
export function htmlToText(html: string): string {
  return convert(html, {
    wordwrap: 78,
    selectors: [
      { selector: 'a', options: { hideLinkHrefIfSameAsText: true } },
      { selector: 'img', format: 'skip' },
      { selector: 'title', format: 'skip' },
    ],
  });
}

export function messageIdFor(deliveryId: string, domain: string): string {
  return `<${deliveryId}@${domain}>`;
}

/** Null when the delivery has no recipient or no subject (nothing that can be sent). */
/**
 * A rendered e-mail in the common layout, as it goes out: the HTML part made from the text
 * when there is none, and the text part from the HTML. Also the admin preview (T4.1).
 */
export function layOutEmail(input: {
  systemName: string;
  logoUrl: string | null;
  hasReplyTo: boolean;
  subject: string;
  html: string | null;
  text: string | null;
}): { subject: string; html: string; text: string } {
  const subject = displayName(input.subject);
  const bodyHtml = input.html ?? textToHtml(input.text ?? '');
  const bodyText = input.text ?? htmlToText(bodyHtml);
  const { html, text } = renderEmailLayout({
    systemName: displayName(input.systemName),
    logoUrl: input.logoUrl,
    subject,
    bodyHtml,
    bodyText,
    hasReplyTo: input.hasReplyTo,
  });
  return { subject, html, text };
}

export function buildEmail(delivery: DeliveryToSend, options: EmailOptions): OutgoingEmail | null {
  const to = delivery.recipient.email;
  const { emailSubject, emailHtml, emailText } = delivery.content;
  if (to === null || emailSubject === null || (emailHtml === null && emailText === null)) {
    return null;
  }
  const fromName = displayName(delivery.systemDisplayName);
  const fromAddress = delivery.emailSender?.address ?? options.defaultFrom;
  const { subject, html, text } = layOutEmail({
    systemName: delivery.systemDisplayName,
    logoUrl: delivery.systemEmailLogoUrl,
    hasReplyTo: delivery.systemEmailReplyTo !== null,
    subject: emailSubject,
    html: emailHtml,
    text: emailText,
  });
  return {
    credentialRef: delivery.emailSender?.credentialRef ?? DEFAULT_CREDENTIAL_REF,
    from: { name: fromName, address: fromAddress },
    to,
    ...(delivery.systemEmailReplyTo === null ? {} : { replyTo: delivery.systemEmailReplyTo }),
    envelopeFrom: options.returnPath ?? fromAddress,
    subject,
    html,
    text,
    messageId: messageIdFor(delivery.deliveryId, options.messageIdDomain),
    headers: {
      'Auto-Submitted': 'auto-generated',
      'X-Auto-Response-Suppress': 'All',
      'X-Avisa-Notification': delivery.notificationId,
    },
  };
}
