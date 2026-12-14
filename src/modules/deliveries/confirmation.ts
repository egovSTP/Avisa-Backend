/**
 * Delivery confirmation (T2.3): what turns a delivery its provider accepted into
 * delivered or failed, and what is recorded when no proof ever comes.
 *
 * - settle(): a delivery report, from whatever source (a provider's callback, a status
 *   query), matched on the provider's reference (deliveries.provider_reference). It goes
 *   through the DeliveryStateMachine, so an applied change fires its webhook; a repeated
 *   report is a no-op, and a late or backwards one is stored with applied = false.
 *   A delivery still queued with AWAITING_DELIVERY_REPORT (an ambiguous attempt that
 *   could not be polled) is settled the same way: queued -> delivered | failed.
 * - sweepUnconfirmed(): a delivery whose confirmation window (deliveries.next_attempt_at)
 *   ended with no final status gets an unconfirmed event. Its status stays as it is
 *   (CLAUDE.md, rule 3: never report what the provider did not say), and a report that
 *   arrives later still settles it.
 *
 * Unitel offers no delivery report and no status query yet
 * (docs/providers/unitel/review.md, gap 1), so for now nothing calls settle() in
 * production: every SMS ends unconfirmed. A provider adapter maps its own codes to a
 * DeliveryReport and calls settle().
 */
import type pg from 'pg';
import type { Logger } from '../../logging/logger.js';
import type { DeliveryChannel } from '../../queue/delivery-queue.js';
import type { DeliveryStatus } from '../notifications/schemas.js';
import type { DeliveryStateMachine } from './state-machine.js';

/** What a provider said about a message it had accepted. */
export interface DeliveryReport {
  channel: DeliveryChannel;
  /** The reference the provider knows the message by (Unitel: the SerialNo). */
  providerRef: string;
  to: 'delivered' | 'failed';
  /** The provider's own code, stored on the delivery event. */
  providerStatus: string;
  /** With to = 'failed': short and stable, e.g. UNITEL_DLR_EXPIRED. Never content. */
  errorCode?: string;
  /** The provider's time, if it gave one. */
  occurredAt?: Date;
}

export type SettleResult =
  /** The status changed (and its webhook was recorded). */
  | { kind: 'applied'; deliveryId: string; from: DeliveryStatus }
  /** Already at that status: a repeated report, nothing written. */
  | { kind: 'duplicate'; deliveryId: string }
  /** Late or backwards (e.g. failed after delivered): stored with applied = false. */
  | { kind: 'ignored'; deliveryId: string; status: DeliveryStatus }
  /** No delivery of that channel has this reference. */
  | { kind: 'unknown-reference' }
  /** More than one delivery has it: nothing changed, so the wrong one is never settled. */
  | { kind: 'ambiguous-reference'; count: number };

/** The error code of a failure report that carries none. */
export const REPORTED_FAILURE = 'PROVIDER_REPORTED_FAILURE';
/** delivery_events.detail of an unconfirmed event. */
export const NO_DELIVERY_REPORT = 'NO_DELIVERY_REPORT';

export interface DeliveryConfirmation {
  settle(report: DeliveryReport): Promise<SettleResult>;
  /** Records the unconfirmed events now due; returns how many. */
  sweepUnconfirmed(options?: { batchSize?: number }): Promise<number>;
}

export interface ConfirmationDeps {
  pool: pg.Pool;
  stateMachine: DeliveryStateMachine;
  logger: Logger;
}

const DEFAULT_BATCH_SIZE = 500;

/**
 * The log redaction masks digit runs shaped like phone numbers inside strings; a numeric
 * reference (Unitel's SerialNo) is no phone number, so it is logged as a number, as the
 * Unitel handler does.
 */
function loggableRef(providerRef: string): string | number {
  return /^[1-9]\d{0,14}$/.test(providerRef) ? Number(providerRef) : providerRef;
}

export function deliveryConfirmation(deps: ConfirmationDeps): DeliveryConfirmation {
  const { pool, stateMachine, logger } = deps;

  return {
    async settle(report) {
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM deliveries WHERE channel = $1 AND provider_reference = $2 LIMIT 2`,
        [report.channel, report.providerRef],
      );
      const context = {
        channel: report.channel,
        providerRef: loggableRef(report.providerRef),
        reported: report.to,
        providerStatus: report.providerStatus,
      };
      const [match, other] = rows;
      if (match === undefined) {
        logger.warn('delivery report for an unknown reference', context);
        return { kind: 'unknown-reference' };
      }
      if (other !== undefined) {
        const count = (
          await pool.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM deliveries WHERE channel = $1 AND provider_reference = $2`,
            [report.channel, report.providerRef],
          )
        ).rows[0]?.n;
        logger.error('delivery report matches more than one delivery; nothing changed', {
          ...context,
          count,
        });
        return { kind: 'ambiguous-reference', count: count ?? 2 };
      }

      const deliveryId = match.id;
      const result = await stateMachine.transition({
        deliveryId,
        to: report.to,
        providerStatus: report.providerStatus,
        errorCode: report.to === 'failed' ? (report.errorCode ?? REPORTED_FAILURE) : null,
        ...(report.occurredAt === undefined ? {} : { occurredAt: report.occurredAt }),
      });
      switch (result.kind) {
        case 'applied':
          return { kind: 'applied', deliveryId, from: result.event.from };
        case 'unchanged':
          return { kind: 'duplicate', deliveryId };
        case 'ignored':
          return { kind: 'ignored', deliveryId, status: result.status };
        case 'missing':
          // Deliveries are never deleted; only possible if it vanished between the reads.
          logger.warn('delivery report for an unknown reference', context);
          return { kind: 'unknown-reference' };
      }
    },

    async sweepUnconfirmed(options = {}) {
      const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
      let total = 0;
      for (;;) {
        // SKIP LOCKED: several workers may sweep at once, and a delivery being settled
        // or sent right now is left for the next sweep.
        const { rows } = await pool.query<{ channel: DeliveryChannel; n: number }>(
          `WITH due AS (
             SELECT id, status FROM deliveries
              WHERE status IN ('sent', 'queued') AND next_attempt_at <= now()
              ORDER BY next_attempt_at
              LIMIT $1
                FOR UPDATE SKIP LOCKED
           ), recorded AS (
             INSERT INTO delivery_events (delivery_id, from_status, to_status, kind, applied, detail)
             SELECT id, status, status, 'unconfirmed', false, $2 FROM due
           ), cleared AS (
             UPDATE deliveries d SET next_attempt_at = NULL, updated_at = now()
               FROM due WHERE d.id = due.id
             RETURNING d.channel
           )
           SELECT channel, count(*)::int AS n FROM cleared GROUP BY channel`,
          [batchSize, NO_DELIVERY_REPORT],
        );
        const swept = rows.reduce((sum, row) => sum + row.n, 0);
        for (const row of rows) {
          logger.info('deliveries left unconfirmed: no delivery report within the window', {
            channel: row.channel,
            count: row.n,
          });
        }
        total += swept;
        if (swept < batchSize) return total;
      }
    },
  };
}
