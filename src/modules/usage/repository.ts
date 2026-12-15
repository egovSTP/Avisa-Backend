/**
 * Usage counters (sms_usage_daily, usage_daily.emails), for limits (T4.2) and for billing
 * each institution.
 *
 * A message is counted once, in the transaction that moves its delivery out of queued
 * into sent (or straight to delivered): the moment the provider accepted it, which is
 * when Unitel bills an SMS. The state machine calls countSmsAccepted() or
 * countEmailAccepted() in that transaction, so a counter never disagrees with the
 * deliveries: both commit or neither does.
 *
 * An SMS row is per day (UTC, of the moment it was accepted), system, the system's
 * institution at that moment, and Sender ID (one Unitel account each). An e-mail row is
 * per day, system and institution.
 */
import type { Queryable } from '../../db/transaction.js';

/** The delivery a provider accepted. */
export interface UsageCount {
  deliveryId: string;
  /** When the provider accepted it; now() if not given. Its UTC date is the day. */
  occurredAt?: Date | null;
}

/**
 * Adds one message and its parts (deliveries.sms_parts, already updated by the same
 * transition) to the delivery's row of the day. Returns false when the delivery is not an
 * SMS with a sender, so nothing could be counted.
 */
export async function countSmsAccepted(db: Queryable, count: UsageCount): Promise<boolean> {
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

/**
 * Adds one e-mail to the delivery's row of the day in usage_daily. Returns false when the
 * delivery is not an e-mail, so nothing was counted.
 */
export async function countEmailAccepted(db: Queryable, count: UsageCount): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO usage_daily AS u (day, system_id, institution_id, emails)
     SELECT (COALESCE($2::timestamptz, now()) AT TIME ZONE 'UTC')::date,
            n.system_id, y.institution_id, 1
       FROM deliveries d
       JOIN notifications n ON n.id = d.notification_id
       JOIN systems y ON y.id = n.system_id
      WHERE d.id = $1 AND d.channel = 'email'
     ON CONFLICT (day, system_id, institution_id) DO UPDATE SET
       emails = u.emails + 1,
       updated_at = now()`,
    [count.deliveryId, count.occurredAt ?? null],
  );
  return result.rowCount === 1;
}
