/**
 * What a bounce does (T3.3). SMTP never proves delivery, so an e-mail stays sent unless a
 * report comes back to the Return-Path (bounces@avisa.gov.st), which the bounce job reads
 * (job.ts). For each message there:
 *
 *   not a DSN (auto-reply, read receipt, spam)          -> 'unrelated': moved aside
 *   a DSN that matches no delivery of ours              -> 'unmatched': moved aside
 *   a DSN about one of our e-mail deliveries            -> 'processed'
 *
 * Matching: the original Message-ID (<delivery id>@<SMTP_MESSAGE_ID_DOMAIN>), else the
 * X-Avisa-Notification header (the notification's e-mail delivery). And the DSN must be
 * about that delivery's recipient: anyone can write to the bounces mailbox, and a report
 * naming another address is not believed.
 *
 * A processed report, in one transaction:
 *   - the email_bounces row (once: the same report read twice changes nothing more);
 *   - Action failed: the delivery fails (sent -> failed), errorCode BOUNCE_<status>, the
 *     DSN status as providerStatus, with its event and webhook. Soft (4.x.x) too: the
 *     remote server gave up, so the message was not delivered;
 *   - Action delivered: proof of delivery (sent -> delivered);
 *   - Action delayed, relayed, expanded: recorded only, the status stays;
 *   - a hard bounce (failed, 5.x.x) suppresses the address: at once for 5.1.x (the
 *     address does not exist; not 5.1.7/5.1.8, the sender's), else when the address has
 *     had suppressAfter hard bounces within windowDays (counted since its last removal
 *     from the list).
 *
 * Nothing here logs the message body or a whole address (CLAUDE.md, rule 6).
 */
import type pg from 'pg';
import { withTransaction } from '../../db/transaction.js';
import type { Logger } from '../../logging/logger.js';
import { maskEmail, redactString } from '../../logging/redact.js';
import type { DeliveryStateMachine, TransitionResult } from '../deliveries/state-machine.js';
import { lastRemoval, suppress } from '../suppressions/repository.js';
import { isHardBounce, isInvalidAddress, parseDsn, type Dsn, type DsnRecipient } from './dsn.js';

export type BounceOutcome = 'processed' | 'unrelated' | 'unmatched';

export interface BounceProcessorDeps {
  pool: pg.Pool;
  stateMachine: DeliveryStateMachine;
  logger: Logger;
  /** Right-hand side of Avisa's Message-IDs (SMTP_MESSAGE_ID_DOMAIN). */
  messageIdDomain: string;
  /** Hard bounces (other than 5.1.x) within windowDays that suppress an address. */
  suppressAfter: number;
  windowDays: number;
}

export interface BounceProcessor {
  /** One message from the mailbox, and when it arrived there. */
  process(raw: Buffer, arrivedAt: Date): Promise<BounceOutcome>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIAGNOSTIC_MAX = 500;

interface DeliveryMatch {
  id: string;
  recipient: string | null;
}

/** The diagnostic as stored: one line, addresses and phone numbers masked, shortened. */
export function storedDiagnostic(diagnostic: string | null): string | null {
  if (diagnostic === null) return null;
  const text = redactString(diagnostic.replace(/\s+/g, ' ').trim());
  return text.length > DIAGNOSTIC_MAX ? `${text.slice(0, DIAGNOSTIC_MAX - 1)}…` : text;
}

export function bounceProcessor(deps: BounceProcessorDeps): BounceProcessor {
  const { pool, stateMachine, logger } = deps;
  const domain = deps.messageIdDomain.toLowerCase();

  /** The delivery id in one of Avisa's Message-IDs, or null. */
  function deliveryIdFrom(messageId: string | null): string | null {
    const match = /^<([^@<>]+)@([^<>]+)>$/.exec(messageId ?? '');
    if (match === null) return null;
    const [, id, host] = match;
    return host?.toLowerCase() === domain && UUID.test(id?.toLowerCase() ?? '')
      ? (id?.toLowerCase() ?? null)
      : null;
  }

  async function findDelivery(dsn: Dsn): Promise<DeliveryMatch | null> {
    const select = `SELECT d.id, n.recipient_email AS recipient
                      FROM deliveries d JOIN notifications n ON n.id = d.notification_id
                     WHERE d.channel = 'email' AND`;
    const byId = deliveryIdFrom(dsn.originalMessageId);
    if (byId !== null) {
      const { rows } = await pool.query<DeliveryMatch>(`${select} d.id = $1`, [byId]);
      if (rows[0] !== undefined) return rows[0];
    }
    const notification = dsn.avisaNotificationId;
    if (notification !== null && UUID.test(notification)) {
      const { rows } = await pool.query<DeliveryMatch>(`${select} d.notification_id = $1`, [
        notification,
      ]);
      if (rows[0] !== undefined) return rows[0];
    }
    return null;
  }

  async function hardBouncesSince(
    client: pg.PoolClient,
    address: string,
    windowStart: Date,
  ): Promise<number> {
    const removed = await lastRemoval(client, address);
    const since = removed !== null && removed > windowStart ? removed : windowStart;
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM email_bounces
        WHERE address = $1 AND action = 'failed' AND status LIKE '5.%' AND created_at > $2`,
      [address, since],
    );
    return rows[0]?.n ?? 0;
  }

  async function record(
    delivery: DeliveryMatch,
    dsn: Dsn,
    report: DsnRecipient,
    arrivedAt: Date,
  ): Promise<{ result: TransitionResult | null; duplicate: boolean; suppressed: boolean }> {
    return withTransaction(pool, async (client) => {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO email_bounces (delivery_id, address, action, status, diagnostic,
                                    reporting_mta, source_key, arrived_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (source_key, delivery_id) DO NOTHING
         RETURNING id::text AS id`,
        [
          delivery.id,
          report.address,
          report.action,
          report.status,
          storedDiagnostic(report.diagnostic),
          dsn.reportingMta?.slice(0, 255) ?? null,
          dsn.sourceKey,
          arrivedAt,
        ],
      );
      const bounceId = inserted.rows[0]?.id;
      if (bounceId === undefined) return { result: null, duplicate: true, suppressed: false };

      let result: TransitionResult | null = null;
      if (report.action === 'failed') {
        result = await stateMachine.transitionIn(client, {
          deliveryId: delivery.id,
          to: 'failed',
          providerStatus: report.status,
          errorCode: `BOUNCE_${report.status}`,
          occurredAt: arrivedAt,
        });
      } else if (report.action === 'delivered') {
        result = await stateMachine.transitionIn(client, {
          deliveryId: delivery.id,
          to: 'delivered',
          providerStatus: report.status,
          occurredAt: arrivedAt,
        });
      }

      let suppressed = false;
      if (isInvalidAddress(report)) {
        suppressed = await suppress(client, {
          address: report.address,
          reason: 'invalid_address',
          status: report.status,
          bounceId,
        });
      } else if (isHardBounce(report)) {
        const windowStart = new Date(Date.now() - deps.windowDays * 86_400_000);
        if ((await hardBouncesSince(client, report.address, windowStart)) >= deps.suppressAfter) {
          suppressed = await suppress(client, {
            address: report.address,
            reason: 'repeated_hard_bounces',
            status: report.status,
            bounceId,
          });
        }
      }
      return { result, duplicate: false, suppressed };
    });
  }

  return {
    async process(raw, arrivedAt) {
      const dsn = await parseDsn(raw);
      if (dsn === null) return 'unrelated';

      const delivery = await findDelivery(dsn);
      const recipient = delivery?.recipient?.toLowerCase() ?? null;
      const report = dsn.recipients.find((r) => r.address === recipient);
      if (delivery === null || report === undefined) {
        logger.warn('bounce matches no e-mail delivery of ours; moved aside', {
          reportingMta: dsn.reportingMta,
          originalMessageId: dsn.originalMessageId,
          avisaNotification: dsn.avisaNotificationId,
          deliveryFound: delivery !== null,
          recipients: dsn.recipients.map((r) => maskEmail(r.address)),
        });
        return 'unmatched';
      }

      const { result, duplicate, suppressed } = await record(delivery, dsn, report, arrivedAt);
      if (result !== null) stateMachine.publish([result]);
      logger.info(duplicate ? 'bounce already recorded' : 'bounce recorded', {
        deliveryId: delivery.id,
        action: report.action,
        status: report.status,
        statusChange: result?.kind ?? null,
        suppressed,
        address: maskEmail(report.address),
      });
      return 'processed';
    },
  };
}
