/**
 * The e-mail as it goes out (T3.1), built from a delivery: who it is from, both parts,
 * its Message-ID and Avisa's headers. Pure: no SMTP here.
 *
 * - From: "<System display name> <address>", where the address is the sender chosen when
 *   the notification was accepted (the system's own, else its institution's, else Avisa's
 *   default from the settings table); SMTP_DEFAULT_FROM only if none was set at all. Reply-To: the system's, if it has one.
 * - Always an HTML and a text part: the text is made from the HTML when the template or
 *   request has none, and the HTML from the text the other way round. (The common
 *   layout comes in T3.3.)
 * - Message-ID <delivery id>@<domain>: on Avisa's domain, and the same on every attempt
 *   of the delivery, so a resend after a dropped connection is recognisable as the same
 *   message (CLAUDE.md, rule 4). It is the delivery's provider reference once accepted.
 * - Auto-Submitted: auto-generated (RFC 3834) and X-Auto-Response-Suppress, so that
 *   out-of-office replies are not sent back; X-Avisa-Notification: <notification id>,
 *   for support and for matching bounces (T3.2).
 */
import { convert } from 'html-to-text';
import { DEFAULT_CREDENTIAL_REF } from '../../config/smtp.js';
import type { DeliveryToSend } from '../handler.js';

export interface EmailOptions {
  defaultFrom: string;
  messageIdDomain: string;
}

export interface OutgoingEmail {
  /** The SMTP login to send with (DEFAULT_CREDENTIAL_REF or the sender's own). */
  credentialRef: string;
  from: { name: string; address: string };
  to: string;
  replyTo?: string;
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

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Paragraphs at blank lines, <br> at single line breaks; everything escaped. */
export function textToHtml(text: string, title: string): string {
  const paragraphs = text
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p !== '')
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>\n')}</p>`);
  return (
    '<!DOCTYPE html>\n<html lang="pt"><head><meta charset="utf-8">' +
    `<title>${escapeHtml(title)}</title></head>\n<body>\n${paragraphs.join('\n')}\n</body></html>\n`
  );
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
export function buildEmail(delivery: DeliveryToSend, options: EmailOptions): OutgoingEmail | null {
  const to = delivery.recipient.email;
  const { emailSubject, emailHtml, emailText } = delivery.content;
  if (to === null || emailSubject === null || (emailHtml === null && emailText === null)) {
    return null;
  }
  const subject = displayName(emailSubject);
  const html = emailHtml ?? textToHtml(emailText ?? '', subject);
  const text = emailText ?? htmlToText(html);
  return {
    credentialRef: delivery.emailSender?.credentialRef ?? DEFAULT_CREDENTIAL_REF,
    from: {
      name: displayName(delivery.systemDisplayName),
      address: delivery.emailSender?.address ?? options.defaultFrom,
    },
    to,
    ...(delivery.systemEmailReplyTo === null ? {} : { replyTo: delivery.systemEmailReplyTo }),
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
