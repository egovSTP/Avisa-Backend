/**
 * Today at a glance, for the dashboard's home page (T5.4): per channel, the deliveries of
 * today's notifications by status and the share that failed; and the systems at or above
 * ALERT_PERCENT of a daily limit.
 *
 * "Today" is the UTC day, as for the daily limits. Admin test sends count in the
 * deliveries, as everywhere on Início; they never count towards a system's limits
 * (usage/limits.ts). A manager's overview reads only their institution's rows (scope).
 * Nothing here is personal data: counts and names of systems and institutions.
 */
import type { Queryable } from '../../db/transaction.js';
import type { Scope } from '../admin/access.js';
import type { Channel, DeliveryStatus } from '../notifications/schemas.js';
import { CHANNELS } from '../notifications/schemas.js';
import { ALERT_PERCENT, type LimitDefaults } from '../usage/limits.js';

export interface ChannelToday {
  channel: Channel;
  total: number;
  queued: number;
  sent: number;
  delivered: number;
  failed: number;
  /** failed / total, 0..1; null when there were none. */
  failureRate: number | null;
}

export type DailyLimitName = 'sms-parts-per-day' | 'emails-per-day';

export interface SystemNearLimit {
  system: {
    id: string;
    name: string;
    displayName: string;
    institution: { id: string; name: string };
  };
  limit: DailyLimitName;
  used: number;
  max: number;
  /** used / max in percent, rounded down. */
  percent: number;
}

export interface Overview {
  /** YYYY-MM-DD (UTC). */
  day: string;
  channels: ChannelToday[];
  /** From this percent of a daily limit a system is listed. */
  alertPercent: number;
  /** Highest percent first. */
  systemsNearLimit: SystemNearLimit[];
}

export async function overview(
  db: Queryable,
  scope: Scope,
  defaults: Pick<LimitDefaults, 'smsPartsPerDay' | 'emailsPerDay'>,
): Promise<Overview> {
  const day = await db.query<{ day: string }>(
    `SELECT to_char((clock_timestamp() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day`,
  );
  const today = day.rows[0]?.day;
  if (today === undefined) throw new Error('no date from the database');

  const counts = await db.query<{ channel: Channel; status: DeliveryStatus; n: number }>(
    `SELECT d.channel, d.status, count(*)::int AS n
       FROM notifications n
       JOIN systems y ON y.id = n.system_id
       JOIN deliveries d ON d.notification_id = n.id
      WHERE n.created_at >= ($1::date)::timestamp AT TIME ZONE 'UTC'
        AND ($2::text IS NULL OR y.institution_id = $2)
      GROUP BY d.channel, d.status`,
    [today, scope.institutionId],
  );
  const channels = CHANNELS.map((channel): ChannelToday => {
    const of = (status: DeliveryStatus) =>
      counts.rows.find((row) => row.channel === channel && row.status === status)?.n ?? 0;
    const line = {
      queued: of('queued'),
      sent: of('sent'),
      delivered: of('delivered'),
      failed: of('failed'),
    };
    const total = line.queued + line.sent + line.delivered + line.failed;
    return { channel, total, ...line, failureRate: total === 0 ? null : line.failed / total };
  });

  // The same counts as the limit check (usage/limits.ts): sent today plus still queued.
  const usage = await db.query<{
    id: string;
    name: string;
    display_name: string;
    institution_id: string;
    institution_name: string;
    sms_max: number;
    email_max: number;
    sms_used: number;
    emails_used: number;
  }>(
    `SELECT y.id, y.name, y.display_name, y.institution_id, i.name AS institution_name,
            COALESCE(y.sms_daily_limit, $3) AS sms_max,
            COALESCE(y.email_daily_limit, $4) AS email_max,
            (COALESCE((SELECT sum(parts) FROM sms_usage_daily u
                        WHERE u.system_id = y.id AND u.day = $1::date), 0)
             + COALESCE(p.sms_parts, 0))::int AS sms_used,
            (COALESCE((SELECT sum(emails) FROM usage_daily u
                        WHERE u.system_id = y.id AND u.day = $1::date), 0)
             + COALESCE(p.emails, 0))::int AS emails_used
       FROM systems y
       JOIN institutions i ON i.id = y.institution_id
       LEFT JOIN usage_pending p ON p.system_id = y.id
      WHERE y.status = 'active' AND ($2::text IS NULL OR y.institution_id = $2)`,
    [today, scope.institutionId, defaults.smsPartsPerDay, defaults.emailsPerDay],
  );
  const systemsNearLimit: SystemNearLimit[] = [];
  for (const row of usage.rows) {
    const system = {
      id: row.id,
      name: row.name,
      displayName: row.display_name,
      institution: { id: row.institution_id, name: row.institution_name },
    };
    const limits: [DailyLimitName, number, number][] = [
      ['sms-parts-per-day', row.sms_used, row.sms_max],
      ['emails-per-day', row.emails_used, row.email_max],
    ];
    for (const [limit, used, max] of limits) {
      // A limit of 0 turns the channel off for the system: nothing to warn about.
      if (max <= 0 || used * 100 < max * ALERT_PERCENT) continue;
      systemsNearLimit.push({ system, limit, used, max, percent: Math.floor((used * 100) / max) });
    }
  }
  systemsNearLimit.sort(
    (a, b) => b.percent - a.percent || a.system.displayName.localeCompare(b.system.displayName),
  );

  return { day: today, channels, alertPercent: ALERT_PERCENT, systemsNearLimit };
}
