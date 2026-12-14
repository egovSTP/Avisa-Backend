/**
 * Reading a bounce: a delivery status notification (DSN, RFC 3464) as it arrives in the
 * bounces mailbox, into what the bounce processor needs. Pure: no database, no IMAP.
 *
 * A DSN is multipart/report; report-type=delivery-status, with a message/delivery-status
 * part (message/global-delivery-status for SMTPUTF8, RFC 6533): one block of fields about
 * the report (Reporting-MTA), then one block per recipient (Final-Recipient, Action,
 * Status, Diagnostic-Code). It usually returns the original message (message/rfc822) or
 * its headers (text/rfc822-headers): there Avisa finds its own Message-ID
 * (<delivery id>@<domain>) and X-Avisa-Notification header.
 *
 * Anything else is not a bounce: an auto-reply, a vacation notice, spam, a bounce in some
 * free-text format. parseDsn() returns null for it; the job moves it aside untouched.
 */
import { createHash } from 'node:crypto';
import { simpleParser } from 'mailparser';

export const DSN_ACTIONS = ['failed', 'delayed', 'delivered', 'relayed', 'expanded'] as const;
export type DsnAction = (typeof DSN_ACTIONS)[number];

/** One recipient's block of a DSN. */
export interface DsnRecipient {
  /** Final-Recipient (else Original-Recipient), lower case. */
  address: string;
  action: DsnAction;
  /** The status code, e.g. 5.1.1. */
  status: string;
  /** Diagnostic-Code without its type: the remote server's own words. */
  diagnostic: string | null;
  remoteMta: string | null;
}

export interface Dsn {
  reportingMta: string | null;
  recipients: DsnRecipient[];
  /** The original message's Message-ID, with its angle brackets, if it came back. */
  originalMessageId: string | null;
  /** The original message's X-Avisa-Notification header, if it came back. */
  avisaNotificationId: string | null;
  /** SHA-256 (hex) of the raw report: the same report read twice is recognised. */
  sourceKey: string;
}

const STATUS = /^([245])\.(\d{1,3})\.(\d{1,3})\b/;
const DELIVERY_STATUS_TYPES = new Set([
  'message/delivery-status',
  'message/global-delivery-status',
]);
const ORIGINAL_TYPES = new Set(['message/rfc822', 'text/rfc822-headers', 'message/global']);

/**
 * Header-style fields ("Name: value", continuation lines start with white space), in
 * blocks separated by blank lines. Names are lower case.
 */
export function fieldBlocks(text: string): Map<string, string>[] {
  const blocks: Map<string, string>[] = [];
  let current = new Map<string, string>();
  let last: string | null = null;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (line.trim() === '') {
      if (current.size > 0) blocks.push(current);
      current = new Map();
      last = null;
      continue;
    }
    if (/^[ \t]/.test(line) && last !== null) {
      current.set(last, `${current.get(last) ?? ''} ${line.trim()}`);
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    last = line.slice(0, colon).trim().toLowerCase();
    // The first occurrence wins, as for message headers.
    if (!current.has(last)) current.set(last, line.slice(colon + 1).trim());
  }
  if (current.size > 0) blocks.push(current);
  return blocks;
}

/** "rfc822; joana@example.org" -> "joana@example.org"; also "utf-8; ...". */
function typedValue(value: string | undefined): string | null {
  if (value === undefined) return null;
  const semicolon = value.indexOf(';');
  const text = (semicolon === -1 ? value : value.slice(semicolon + 1)).trim();
  return text === '' ? null : text;
}

function address(value: string | undefined): string | null {
  const text = typedValue(value)?.replace(/^<|>$/g, '').trim().toLowerCase();
  return text !== undefined && /^[^\s@]+@[^\s@]+$/.test(text) ? text : null;
}

function recipient(block: Map<string, string>): DsnRecipient | null {
  const to = address(block.get('final-recipient')) ?? address(block.get('original-recipient'));
  const action = block.get('action')?.toLowerCase().split(/\s/)[0];
  const status = STATUS.exec(block.get('status') ?? '');
  if (to === null || status === null || !DSN_ACTIONS.includes(action as DsnAction)) return null;
  return {
    address: to,
    action: action as DsnAction,
    status: `${status[1] ?? ''}.${status[2] ?? ''}.${status[3] ?? ''}`,
    diagnostic: typedValue(block.get('diagnostic-code')),
    remoteMta: typedValue(block.get('remote-mta')),
  };
}

/** The header section of a returned message: up to its first blank line. */
function headerSection(content: string): Map<string, string> {
  const end = content.search(/\r?\n\r?\n/);
  return fieldBlocks(end === -1 ? content : content.slice(0, end))[0] ?? new Map<string, string>();
}

/** The report, or null when the message is not a DSN. */
export async function parseDsn(raw: Buffer): Promise<Dsn | null> {
  const mail = await simpleParser(raw, { keepDeliveryStatus: true, skipHtmlToText: true });
  const contentType = mail.headers.get('content-type') as
    { value?: string; params?: Record<string, string> } | undefined;
  if (
    contentType?.value?.toLowerCase() !== 'multipart/report' ||
    contentType.params?.['report-type']?.toLowerCase() !== 'delivery-status'
  ) {
    return null;
  }

  const statusPart = mail.attachments.find((a) =>
    DELIVERY_STATUS_TYPES.has(a.contentType.toLowerCase()),
  );
  if (statusPart === undefined) return null;
  const [perMessage, ...perRecipient] = fieldBlocks(statusPart.content.toString('utf8'));
  const recipients = perRecipient.map(recipient).filter((r) => r !== null);
  if (recipients.length === 0) return null;

  const original = mail.attachments.find((a) => ORIGINAL_TYPES.has(a.contentType.toLowerCase()));
  const headers =
    original === undefined
      ? new Map<string, string>()
      : headerSection(original.content.toString('utf8'));
  const messageId = /<[^<>\s]+>/.exec(headers.get('message-id') ?? '')?.[0] ?? null;
  const notification = headers.get('x-avisa-notification')?.trim().toLowerCase() ?? null;

  return {
    reportingMta: typedValue(perMessage?.get('reporting-mta')),
    recipients,
    originalMessageId: messageId,
    avisaNotificationId: notification === '' ? null : notification,
    sourceKey: createHash('sha256').update(raw).digest('hex'),
  };
}

/** Status class 5 with Action: failed. */
export function isHardBounce(r: Pick<DsnRecipient, 'action' | 'status'>): boolean {
  return r.action === 'failed' && r.status.startsWith('5.');
}

/**
 * 5.1.x says the address itself is wrong (no such mailbox, no such domain, the mailbox
 * moved): suppressed on the first bounce. Except 5.1.7 and 5.1.8, which are about the
 * sender's address, i.e. Avisa's.
 */
export function isInvalidAddress(r: Pick<DsnRecipient, 'action' | 'status'>): boolean {
  return (
    isHardBounce(r) && /^5\.1\.\d+$/.test(r.status) && r.status !== '5.1.7' && r.status !== '5.1.8'
  );
}
