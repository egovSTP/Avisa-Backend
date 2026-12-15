/**
 * DeliveryStateMachine: the only code that changes a delivery's status (CLAUDE.md, rule 3).
 *
 *   queued -> sent       the provider accepted it
 *   queued -> delivered  proof of delivery straight away (in-app)
 *   queued -> failed     refused for good, or out of attempts
 *   sent   -> delivered  the provider proved delivery (T2.3)
 *   sent   -> failed     the provider reported a failure (T2.3)
 *
 * A delivery the provider accepted waits for proof until its confirmation window ends
 * (deliveries.next_attempt_at, set from confirmBy). Then the confirmation sweep records an
 * unconfirmed event and leaves the status alone (confirmation.ts); a report that comes
 * later still settles it.
 *
 * delivered and failed are final, with one exception: an operator may replay a failed
 * delivery the provider never took (reopenIn(), ADR 0008): failed -> queued, recorded as a
 * replayed event. No provider report and no worker can make that change.
 *
 * Each change is written with its delivery_events row in
 * the same transaction, and the UPDATE only applies while the status is still the one
 * read (optimistic locking): of two concurrent changes, one applies and the other sees
 * the new status. A change to the status the delivery already has is a duplicate: nothing
 * is written. Any other change (a late report that would move it backwards, or out of a
 * final status) is recorded as an event with applied = false and changes nothing.
 *
 * An SMS or an e-mail leaving queued for sent (or straight for delivered) is when the
 * provider accepted it, and when Unitel bills an SMS: its usage (sms_usage_daily,
 * usage_daily.emails) is counted in the same transaction, once, since a delivery leaves
 * queued only once. The daily limits (T4.2) read these counters.
 *
 * Applied changes are published on the DeliveryEventBus and counted, after the commit.
 * Work that must commit with the change (recording its webhook, T1.6) goes in
 * inTransaction hooks, which run after its delivery_events row is written.
 */
import type pg from 'pg';
import { withTransaction } from '../../db/transaction.js';
import type { Logger } from '../../logging/logger.js';
import type { DeliveryChannel } from '../../queue/delivery-queue.js';
import type { DeliveryStatus } from '../notifications/schemas.js';
import { countEmailAccepted, countSmsAccepted } from '../usage/repository.js';
import type { DeliveryEventBus, DeliveryStatusChanged } from './events.js';
import type { DeliveryMetrics } from './metrics.js';

export const TRANSITIONS: Readonly<Record<DeliveryStatus, readonly DeliveryStatus[]>> = {
  queued: ['sent', 'delivered', 'failed'],
  sent: ['delivered', 'failed'],
  delivered: [],
  failed: [],
};

export function isAllowedTransition(from: DeliveryStatus, to: DeliveryStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export interface StatusChange {
  deliveryId: string;
  to: Exclude<DeliveryStatus, 'queued'>;
  /** The provider's time, if it gave one; otherwise now. */
  occurredAt?: Date;
  providerRef?: string | null;
  providerStatus?: string | null;
  /** For failed: stored as the delivery's last error. Never content or recipient. */
  errorCode?: string | null;
  /** SMS parts billed; ignored for other channels. */
  parts?: number | null;
  /** True when this change is the result of a provider attempt made now. */
  countAttempt?: boolean;
  /**
   * With to = 'sent': the end of its confirmation window (T2.3). Without a final status by
   * then, the confirmation sweep records an unconfirmed event. Ignored for any other
   * status: a final status clears the window.
   */
  confirmBy?: Date | null;
  /**
   * Apply only from this status; from any other, do nothing (not even record it). For
   * changes that only make sense from one place, e.g. a dead letter fails only a delivery
   * that is still queued.
   */
  onlyFrom?: DeliveryStatus;
}

export type TransitionResult =
  | { kind: 'applied'; event: DeliveryStatusChanged }
  /** Already at that status: a duplicate, nothing written. */
  | { kind: 'unchanged'; status: DeliveryStatus }
  /** Not an allowed transition: recorded with applied = false, status unchanged. */
  | { kind: 'ignored'; status: DeliveryStatus; eventId: string }
  | { kind: 'missing' };

/** An operator's replay of one failed delivery (ADR 0008). */
export interface Reopening {
  deliveryId: string;
  /** Stored as the replayed event's detail: who and why. Never content or recipient. */
  detail: string;
}

export type ReopenResult =
  | { kind: 'applied'; event: DeliveryStatusChanged }
  /** Not failed, or the provider may have the message: nothing written. */
  | { kind: 'refused'; reason: 'not-failed' | 'provider-may-have-it' }
  | { kind: 'missing' };

export interface DeliveryStateMachine {
  /** Within the caller's transaction; the caller calls publish() after its commit. */
  transitionIn(client: pg.PoolClient, change: StatusChange): Promise<TransitionResult>;
  /**
   * failed -> queued, within the caller's transaction, which must also enqueue its job.
   * Only for a delivery the provider never took: no provider reference and no ambiguous
   * attempt. Its attempts start again from zero; the history stays in delivery_events.
   */
  reopenIn(client: pg.PoolClient, reopening: Reopening): Promise<ReopenResult>;
  publish(results: readonly TransitionResult[]): void;
  /** In a transaction of its own, published once committed (delivery reports, T2.3). */
  transition(change: StatusChange): Promise<TransitionResult>;
}

/** Runs inside the transaction of an applied change; an error rolls the change back. */
export type InTransactionHook = (
  client: pg.PoolClient,
  event: DeliveryStatusChanged,
) => Promise<void>;

export interface StateMachineDeps {
  pool: pg.Pool;
  events: DeliveryEventBus;
  metrics: DeliveryMetrics;
  logger: Logger;
  /** In order, for every applied change (e.g. the webhook recorder). */
  inTransaction?: readonly InTransactionHook[];
}

interface CurrentRow {
  status: DeliveryStatus;
  channel: DeliveryChannel;
  notification_id: string;
  system_id: string;
  sms_parts: number | null;
}

/** Concurrent changes to one delivery are rare; a few re-reads settle them. */
const MAX_RACES = 3;

export function deliveryStateMachine(deps: StateMachineDeps): DeliveryStateMachine {
  const { events, metrics, logger } = deps;

  async function insertEvent(
    client: pg.PoolClient,
    change: StatusChange,
    from: DeliveryStatus,
    applied: boolean,
  ): Promise<{ id: string; occurredAt: Date }> {
    const { rows } = await client.query<{ id: string; occurred_at: Date }>(
      `INSERT INTO delivery_events (delivery_id, from_status, to_status, provider_status, detail,
                                    occurred_at, applied)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, now()), $7)
       RETURNING id::text AS id, occurred_at`,
      [
        change.deliveryId,
        from,
        change.to,
        change.providerStatus ?? null,
        change.to === 'failed' ? (change.errorCode ?? null) : null,
        change.occurredAt ?? null,
        applied,
      ],
    );
    const row = rows[0];
    if (row === undefined) throw new Error('INSERT INTO delivery_events returned no row');
    return { id: row.id, occurredAt: row.occurred_at };
  }

  async function transitionIn(
    client: pg.PoolClient,
    change: StatusChange,
  ): Promise<TransitionResult> {
    for (let race = 0; race < MAX_RACES; race++) {
      const current = (
        await client.query<CurrentRow>(
          `SELECT d.status, d.channel, d.notification_id, n.system_id, d.sms_parts
             FROM deliveries d JOIN notifications n ON n.id = d.notification_id
            WHERE d.id = $1`,
          [change.deliveryId],
        )
      ).rows[0];
      if (current === undefined) return { kind: 'missing' };
      const from = current.status;

      if (from === change.to) return { kind: 'unchanged', status: from };
      if (change.onlyFrom !== undefined && from !== change.onlyFrom) {
        return { kind: 'unchanged', status: from };
      }

      if (!isAllowedTransition(from, change.to)) {
        const event = await insertEvent(client, change, from, false);
        logger.warn('delivery status change ignored', {
          deliveryId: change.deliveryId,
          channel: current.channel,
          status: from,
          reported: change.to,
          providerStatus: change.providerStatus ?? null,
        });
        return { kind: 'ignored', status: from, eventId: event.id };
      }

      const parts = current.channel === 'sms' ? (change.parts ?? null) : null;
      const updated = await client.query(
        `UPDATE deliveries SET
           status = $2::delivery_status,
           sent_at = CASE WHEN $2 = 'sent' THEN COALESCE($3::timestamptz, now()) ELSE sent_at END,
           delivered_at = CASE WHEN $2 = 'delivered' THEN COALESCE($3::timestamptz, now()) ELSE delivered_at END,
           failed_at = CASE WHEN $2 = 'failed' THEN COALESCE($3::timestamptz, now()) ELSE failed_at END,
           provider_reference = COALESCE($4, provider_reference),
           sms_parts = COALESCE($5::smallint, sms_parts),
           last_error = CASE WHEN $2 = 'failed' THEN COALESCE($6, last_error) ELSE NULL END,
           attempts = attempts + $7,
           next_attempt_at = CASE WHEN $2 = 'sent' THEN $9::timestamptz END,
           updated_at = now()
         WHERE id = $1 AND status = $8::delivery_status`,
        [
          change.deliveryId,
          change.to,
          change.occurredAt ?? null,
          change.providerRef ?? null,
          parts,
          change.errorCode ?? null,
          change.countAttempt === true ? 1 : 0,
          from,
          change.confirmBy ?? null,
        ],
      );
      if (updated.rowCount !== 1) continue; // changed meanwhile: read it again

      const event = await insertEvent(client, change, from, true);
      if (current.channel === 'sms' && from === 'queued' && change.to !== 'failed') {
        const counted = await countSmsAccepted(client, {
          deliveryId: change.deliveryId,
          occurredAt: change.occurredAt ?? null,
        });
        if (!counted) {
          // Not possible while deliveries_sms_has_sender holds; never block the change for it.
          logger.error('SMS accepted but not counted: the delivery has no sender', {
            alert: 'usage',
            deliveryId: change.deliveryId,
          });
        }
      }
      if (current.channel === 'email' && from === 'queued' && change.to !== 'failed') {
        await countEmailAccepted(client, {
          deliveryId: change.deliveryId,
          occurredAt: change.occurredAt ?? null,
        });
      }
      const applied: DeliveryStatusChanged = {
        eventId: event.id,
        deliveryId: change.deliveryId,
        notificationId: current.notification_id,
        systemId: current.system_id,
        channel: current.channel,
        from,
        to: change.to,
        occurredAt: event.occurredAt,
        providerStatus: change.providerStatus ?? null,
        errorCode: change.to === 'failed' ? (change.errorCode ?? null) : null,
        parts: parts ?? current.sms_parts,
      };
      for (const hook of deps.inTransaction ?? []) await hook(client, applied);
      return { kind: 'applied', event: applied };
    }
    throw new Error(`delivery ${change.deliveryId} kept changing during a status change`);
  }

  async function reopenIn(client: pg.PoolClient, reopening: Reopening): Promise<ReopenResult> {
    const current = (
      await client.query<CurrentRow & { taken: boolean }>(
        `SELECT d.status, d.channel, d.notification_id, n.system_id, d.sms_parts,
                (d.provider_reference IS NOT NULL OR d.ambiguous_attempts > 0) AS taken
           FROM deliveries d JOIN notifications n ON n.id = d.notification_id
          WHERE d.id = $1
          FOR NO KEY UPDATE OF d`,
        [reopening.deliveryId],
      )
    ).rows[0];
    if (current === undefined) return { kind: 'missing' };
    if (current.status !== 'failed') return { kind: 'refused', reason: 'not-failed' };
    if (current.taken) return { kind: 'refused', reason: 'provider-may-have-it' };

    await client.query(
      `UPDATE deliveries SET
         status = 'queued', failed_at = NULL, last_error = NULL, attempts = 0,
         next_attempt_at = NULL, updated_at = now()
       WHERE id = $1`,
      [reopening.deliveryId],
    );
    const { rows } = await client.query<{ id: string; occurred_at: Date }>(
      `INSERT INTO delivery_events (delivery_id, from_status, to_status, detail, kind)
       VALUES ($1, 'failed', 'queued', $2, 'replayed')
       RETURNING id::text AS id, occurred_at`,
      [reopening.deliveryId, reopening.detail],
    );
    const row = rows[0];
    if (row === undefined) throw new Error('INSERT INTO delivery_events returned no row');
    const applied: DeliveryStatusChanged = {
      eventId: row.id,
      deliveryId: reopening.deliveryId,
      notificationId: current.notification_id,
      systemId: current.system_id,
      channel: current.channel,
      from: 'failed',
      to: 'queued',
      occurredAt: row.occurred_at,
      providerStatus: null,
      errorCode: null,
      parts: current.sms_parts,
    };
    for (const hook of deps.inTransaction ?? []) await hook(client, applied);
    return { kind: 'applied', event: applied };
  }

  function publish(results: readonly TransitionResult[]): void {
    for (const result of results) {
      if (result.kind !== 'applied') continue;
      const { event } = result;
      metrics.increment(event.channel, event.to);
      logger.info('delivery status changed', {
        deliveryId: event.deliveryId,
        notificationId: event.notificationId,
        channel: event.channel,
        from: event.from,
        to: event.to,
        providerStatus: event.providerStatus,
        errorCode: event.errorCode,
      });
      events.publish(event);
    }
  }

  return {
    transitionIn,
    reopenIn,
    publish,
    async transition(change) {
      const result = await withTransaction(deps.pool, (client) => transitionIn(client, change));
      publish([result]);
      return result;
    },
  };
}
