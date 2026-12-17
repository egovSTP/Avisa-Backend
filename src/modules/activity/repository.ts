/**
 * Activity over a period (Início's charts): the deliveries of the notifications created
 * between two UTC days, by channel and status, over time, by system and by failure code,
 * with the SMS parts Unitel billed and the same totals for the period just before.
 *
 * Admin test sends count: they are real sends (their SMS parts are billed), as in the
 * delivery log and the usage report. A manager's activity reads only
 * their institution's rows (scope). Nothing here is personal data: counts, error codes,
 * and names of systems and institutions.
 */
import type { Queryable } from '../../db/transaction.js';
import type { Scope } from '../admin/access.js';
import type { Channel, DeliveryStatus } from '../notifications/schemas.js';
import { CHANNELS } from '../notifications/schemas.js';

export type Granularity = 'hour' | 'day' | 'week';

/** One day: by hour. Up to 92 days: by day. Longer: by ISO week (from Monday). */
export function granularityOf(from: string, to: string): Granularity {
  if (from === to) return 'hour';
  return daysBetween(from, to) < 92 ? 'day' : 'week';
}

const DAY_MS = 86_400_000;

/** Whole days from `from` to `to` (YYYY-MM-DD, UTC); 0 for the same day. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** `day` moved by `offset` days. */
export function addDays(day: string, offset: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
}

/** The period of the same length that ends the day before `from`. */
export function previousPeriod(from: string, to: string): { from: string; to: string } {
  const length = daysBetween(from, to) + 1;
  return { from: addDays(from, -length), to: addDays(from, -1) };
}

export interface StatusCounts {
  total: number;
  queued: number;
  sent: number;
  delivered: number;
  failed: number;
}

export interface ChannelActivity extends StatusCounts {
  channel: Channel;
}

export interface ActivityBucket {
  /** Start of the bucket: YYYY-MM-DDTHH:00:00Z by hour, YYYY-MM-DD by day or week. */
  start: string;
  byChannel: Record<Channel, number>;
  delivered: number;
  failed: number;
}

export interface SystemActivity {
  system: {
    id: string;
    name: string;
    displayName: string;
    institution: { id: string; name: string };
  };
  total: number;
  delivered: number;
  failed: number;
}

export interface FailureReason {
  /** The last error's code; null when the delivery failed without one. */
  code: string | null;
  count: number;
}

export interface Activity {
  from: string;
  to: string;
  granularity: Granularity;
  totals: StatusCounts & { smsParts: number };
  previous: {
    from: string;
    to: string;
    total: number;
    delivered: number;
    failed: number;
    smsParts: number;
  };
  channels: ChannelActivity[];
  /** Every bucket of the period, empty ones included, oldest first. */
  series: ActivityBucket[];
  /** The systems with the most deliveries, most first. */
  topSystems: SystemActivity[];
  /** The most frequent failure codes, most first. */
  failureReasons: FailureReason[];
}

export interface ActivityFilter {
  from: string;
  to: string;
  institutionId?: string | undefined;
  systemId?: string | undefined;
}

export const TOP_SYSTEMS = 8;
export const TOP_FAILURES = 6;

/** Notifications of the period ($4 inclusive to $5 exclusive) that the filters allow. */
const SCOPED = `FROM notifications n
       JOIN systems y ON y.id = n.system_id
       JOIN institutions i ON i.id = y.institution_id
       JOIN deliveries d ON d.notification_id = n.id
      WHERE n.created_at >= ($4::date)::timestamp AT TIME ZONE 'UTC'
        AND n.created_at < ($5::date + 1)::timestamp AT TIME ZONE 'UTC'
        AND ($1::text IS NULL OR y.institution_id = $1)
        AND ($2::text IS NULL OR y.institution_id = $2)
        AND ($3::uuid IS NULL OR n.system_id = $3)`;

function emptyCounts(): StatusCounts {
  return { total: 0, queued: 0, sent: 0, delivered: 0, failed: 0 };
}

function add(counts: StatusCounts, status: DeliveryStatus, n: number): void {
  counts[status] += n;
  counts.total += n;
}

/** Every bucket start of the period, as the series query writes them. */
export function bucketStarts(from: string, to: string, granularity: Granularity): string[] {
  if (granularity === 'hour') {
    return Array.from({ length: 24 }, (_, h) => `${from}T${String(h).padStart(2, '0')}:00:00Z`);
  }
  const starts: string[] = [];
  let day = from;
  if (granularity === 'week') {
    // ISO weeks start on Monday; the first bucket is the week `from` falls in.
    const weekday = (new Date(`${from}T00:00:00Z`).getUTCDay() + 6) % 7;
    day = addDays(from, -weekday);
  }
  const step = granularity === 'week' ? 7 : 1;
  while (day <= to) {
    starts.push(day);
    day = addDays(day, step);
  }
  return starts;
}

export async function activity(
  db: Queryable,
  scope: Scope,
  filter: ActivityFilter,
): Promise<Activity> {
  const { from, to } = filter;
  const granularity = granularityOf(from, to);
  const previous = previousPeriod(from, to);
  const params = (start: string, end: string) => [
    scope.institutionId,
    filter.institutionId ?? null,
    filter.systemId ?? null,
    start,
    end,
  ];

  const [byStatus, before, series, systems, failures, parts] = await Promise.all([
    db.query<{ channel: Channel; status: DeliveryStatus; n: number }>(
      `SELECT d.channel, d.status, count(*)::int AS n ${SCOPED} GROUP BY d.channel, d.status`,
      params(from, to),
    ),
    db.query<{ status: DeliveryStatus; n: number }>(
      `SELECT d.status, count(*)::int AS n ${SCOPED} GROUP BY d.status`,
      params(previous.from, previous.to),
    ),
    db.query<{ start: string; channel: Channel; status: DeliveryStatus; n: number }>(
      `SELECT to_char(date_trunc($6, n.created_at AT TIME ZONE 'UTC'), $7) AS start,
              d.channel, d.status, count(*)::int AS n
         ${SCOPED}
        GROUP BY 1, d.channel, d.status`,
      [
        ...params(from, to),
        granularity,
        granularity === 'hour' ? 'YYYY-MM-DD"T"HH24":00:00Z"' : 'YYYY-MM-DD',
      ],
    ),
    db.query<{
      id: string;
      name: string;
      display_name: string;
      institution_id: string;
      institution_name: string;
      total: number;
      delivered: number;
      failed: number;
    }>(
      `SELECT y.id, y.name, y.display_name, y.institution_id, i.name AS institution_name,
              count(*)::int AS total,
              (count(*) FILTER (WHERE d.status = 'delivered'))::int AS delivered,
              (count(*) FILTER (WHERE d.status = 'failed'))::int AS failed
         ${SCOPED}
        GROUP BY y.id, i.name
        ORDER BY total DESC, y.display_name
        LIMIT ${String(TOP_SYSTEMS)}`,
      params(from, to),
    ),
    db.query<{ code: string | null; n: number }>(
      `SELECT d.last_error AS code, count(*)::int AS n
         ${SCOPED} AND d.status = 'failed'
        GROUP BY d.last_error
        ORDER BY n DESC, d.last_error NULLS LAST
        LIMIT ${String(TOP_FAILURES)}`,
      params(from, to),
    ),
    // What Unitel billed, by the day it accepted the SMS (the usage report's numbers).
    db.query<{ current: number; previous: number }>(
      `SELECT COALESCE(sum(parts) FILTER (WHERE u.day BETWEEN $4::date AND $5::date), 0)::int
                AS current,
              COALESCE(sum(parts) FILTER (WHERE u.day BETWEEN $6::date AND $7::date), 0)::int
                AS previous
         FROM sms_usage_daily u
        WHERE u.day BETWEEN $6::date AND $5::date
          AND ($1::text IS NULL OR u.institution_id = $1)
          AND ($2::text IS NULL OR u.institution_id = $2)
          AND ($3::uuid IS NULL OR u.system_id = $3)`,
      [...params(from, to), previous.from, previous.to],
    ),
  ]);

  const channels = CHANNELS.map((channel): ChannelActivity => {
    const counts = emptyCounts();
    for (const row of byStatus.rows) if (row.channel === channel) add(counts, row.status, row.n);
    return { channel, ...counts };
  });
  const totals = emptyCounts();
  for (const row of byStatus.rows) add(totals, row.status, row.n);

  const previousCounts = emptyCounts();
  for (const row of before.rows) add(previousCounts, row.status, row.n);

  const buckets = new Map<string, ActivityBucket>(
    bucketStarts(from, to, granularity).map((start) => [
      start,
      { start, byChannel: { sms: 0, email: 0, inapp: 0 }, delivered: 0, failed: 0 },
    ]),
  );
  for (const row of series.rows) {
    const bucket = buckets.get(row.start);
    if (bucket === undefined) continue;
    bucket.byChannel[row.channel] += row.n;
    if (row.status === 'delivered') bucket.delivered += row.n;
    if (row.status === 'failed') bucket.failed += row.n;
  }

  const smsParts = parts.rows[0] ?? { current: 0, previous: 0 };
  return {
    from,
    to,
    granularity,
    totals: { ...totals, smsParts: smsParts.current },
    previous: {
      ...previous,
      total: previousCounts.total,
      delivered: previousCounts.delivered,
      failed: previousCounts.failed,
      smsParts: smsParts.previous,
    },
    channels,
    series: [...buckets.values()],
    topSystems: systems.rows.map((row) => ({
      system: {
        id: row.id,
        name: row.name,
        displayName: row.display_name,
        institution: { id: row.institution_id, name: row.institution_name },
      },
      total: row.total,
      delivered: row.delivered,
      failed: row.failed,
    })),
    failureReasons: failures.rows.map((row) => ({ code: row.code, count: row.n })),
  };
}
