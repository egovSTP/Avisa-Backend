/**
 * Usage counters (sms_usage_daily), for limits and for billing each institution.
 *
 * An SMS is counted once, in the transaction that moves its delivery out of queued into
 * sent (or straight to delivered): the moment Unitel accepted it, which is when it bills.
 * The state machine calls countSmsAccepted() in that transaction, so a counter never
 * disagrees with the deliveries: both commit or neither does.
 *
 * The row is per day (UTC, of the moment it was accepted), system, the system's
 * institution at that moment, and Sender ID (one Unitel account each).
 */
import type { Queryable } from '../../db/transaction.js';

export interface SmsUsageCount {
  deliveryId: string;
  /** When the provider accepted it; now() if not given. Its UTC date is the day. */
  occurredAt?: Date | null;
}

/**
 * Adds one message and its parts (deliveries.sms_parts, already updated by the same
 * transition) to the delivery's row of the day. Returns false when the delivery is not an
 * SMS with a sender, so nothing could be counted.
 */
export async function countSmsAccepted(db: Queryable, count: SmsUsageCount): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO sms_usage_daily AS u (day, system_id, institution_id, sms_sender_id, messages, parts)
     SELECT (COALESCE($2::timestamptz, now()) AT TIME ZONE 'UTC')::date,
            n.system_id, y.institution_id, d.sms_sender_id, 1, COALESCE(d.sms_parts, 1)
       FROM deliveries d
       JOIN notifications n ON n.id = d.notification_id
       JOIN systems y ON y.id = n.system_id
      WHERE d.id = $1 AND d.channel = 'sms' AND d.sms_sender_id IS NOT NULL
     ON CONFLICT (day, system_id, institution_id, sms_sender_id) DO UPDATE SET
       messages = u.messages + 1,
       parts = u.parts + EXCLUDED.parts,
       updated_at = now()`,
    [count.deliveryId, count.occurredAt ?? null],
  );
  return result.rowCount === 1;
}
