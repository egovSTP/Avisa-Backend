/**
 * Limits per system (T4.2), checked when a notification is requested (POST
 * /notifications), in the transaction that stores it:
 *
 *   requests-per-minute               notifications accepted in the last 60 s
 *   messages-per-recipient-per-hour   notifications to the same phone, e-mail or user id
 *                                     in the last hour (any one of them matching)
 *   sms-parts-per-day                 SMS parts today (UTC): sent (sms_usage_daily, every
 *                                     sender of the system) plus still queued (usage_pending)
 *   emails-per-day                    e-mails today (UTC): sent (usage_daily) plus queued
 *
 * Each limit is the system's own (systems.*_limit, set through the admin API), or the
 * default from the configuration when null. A daily limit is only checked for a request
 * that uses its channel: a system out of SMS can still send e-mail.
 *
 * Correct across several API instances: the transaction first takes an advisory lock for
 * the system (lock()), so one request of a system decides at a time, and check() runs
 * after the notification and its deliveries are written, counting them. Over a limit,
 * check() throws and the whole transaction rolls back: nothing is stored, nothing counts.
 * The windows are counted from the notifications themselves, so a repeated request (same
 * idempotency key) never counts: it writes no row. Admin test sends (is_test) have their
 * own limit and are not counted here.
 *
 * Reaching 80% (and 100%) of a daily limit is reported with a warning that monitoring
 * (T4.4) alerts on: { alert: 'usage-limit', limit, percent }. Logged after the commit,
 * by report(), so a rolled-back request reports nothing.
 */
import type pg from 'pg';
import type { Env } from '../../config/env.js';
import { AppError, type AppErrorOptions } from '../../http/errors.js';
import type { Logger } from '../../logging/logger.js';

export type LimitName =
  | 'requests-per-minute'
  | 'messages-per-recipient-per-hour'
  | 'sms-parts-per-day'
  | 'emails-per-day';

export interface LimitDefaults {
  requestsPerMinute: number;
  messagesPerRecipientPerHour: number;
  smsPartsPerDay: number;
  emailsPerDay: number;
}

export function limitDefaultsFromEnv(
  env: Pick<
    Env,
    | 'LIMIT_REQUESTS_PER_MINUTE'
    | 'LIMIT_MESSAGES_PER_RECIPIENT_PER_HOUR'
    | 'LIMIT_SMS_PARTS_PER_DAY'
    | 'LIMIT_EMAILS_PER_DAY'
  >,
): LimitDefaults {
  return {
    requestsPerMinute: env.LIMIT_REQUESTS_PER_MINUTE,
    messagesPerRecipientPerHour: env.LIMIT_MESSAGES_PER_RECIPIENT_PER_HOUR,
    smsPartsPerDay: env.LIMIT_SMS_PARTS_PER_DAY,
    emailsPerDay: env.LIMIT_EMAILS_PER_DAY,
  };
}

/** 429 with Retry-After; `limit` says which one was hit. */
export class UsageLimitError extends AppError {
  override readonly status = 429;
  override readonly code = 'usage-limit-exceeded';
  override readonly title = 'Limite de utilização atingido';
  readonly limit: LimitName;
  readonly retryAfter: number;

  constructor(
    limit: LimitName,
    max: number,
    retryAfter: number,
    detail: string,
    options: AppErrorOptions = {},
  ) {
    super(detail, {
      ...options,
      extensions: { limit, max, retryAfter },
      headers: { 'Retry-After': String(retryAfter) },
    });
    this.limit = limit;
    this.retryAfter = retryAfter;
  }
}

/** A daily limit crossed by an accepted request: logged once committed. */
export interface LimitWarning {
  limit: Extract<LimitName, 'sms-parts-per-day' | 'emails-per-day'>;
  percent: 80 | 100;
  used: number;
  max: number;
}

export interface LimitCheck {
  systemId: string;
  notificationId: string;
  /** The recipients stored on the notification (those of the requested channels). */
  recipient: { phone: string | null; email: string | null; userId: string | null };
  /** What this notification adds while queued: its SMS parts and e-mails. */
  smsParts: number;
  emails: number;
}

export interface UsageLimits {
  /** First in the transaction: one request of the system decides at a time. */
  lock(client: pg.PoolClient, systemId: string): Promise<void>;
  /**
   * After the notification and its deliveries are written, before they are enqueued.
   * Throws UsageLimitError over a limit; otherwise the warnings for report().
   */
  check(client: pg.PoolClient, input: LimitCheck): Promise<LimitWarning[]>;
  /** After the commit. */
  report(system: { id: string; name: string }, warnings: readonly LimitWarning[]): void;
}

/** pg_advisory_xact_lock namespace for a system's limits; unique within Avisa. */
export const USAGE_LIMIT_LOCK = 31_006;

export const ALERT_PERCENT = 80;

const MINUTE = 60;
const HOUR = 3600;

/** Seconds until the next UTC midnight, when the daily counters start again. */
export function secondsUntilUtcMidnight(now: Date = new Date()): number {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, Math.ceil((midnight - now.getTime()) / 1000));
}

/** The warnings for a daily counter that went from before to after (after <= max). */
export function crossings(
  limit: LimitWarning['limit'],
  before: number,
  after: number,
  max: number,
): LimitWarning[] {
  const warnings: LimitWarning[] = [];
  if (max <= 0 || after <= before) return warnings;
  const alertAt = (max * ALERT_PERCENT) / 100;
  if (before < alertAt && after >= alertAt) {
    warnings.push({ limit, percent: ALERT_PERCENT, used: after, max });
  }
  if (before < max && after >= max) warnings.push({ limit, percent: 100, used: after, max });
  return warnings;
}

interface Hit {
  limit: LimitName;
  max: number;
  retryAfter: number;
  detail: string;
}

interface Window {
  /** SQL condition on notifications, beyond the system and the window. Constants only. */
  where: string;
  values: unknown[];
  seconds: number;
}

/** The text of a count of SMS parts or e-mails. */
function quantity(n: number, one: string, many: string): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

export function usageLimits(deps: { defaults: LimitDefaults; logger: Logger }): UsageLimits {
  const { defaults, logger } = deps;

  /** Notifications of the system in the window, this one included. */
  async function countWindow(client: pg.PoolClient, systemId: string, w: Window) {
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM notifications
        WHERE system_id = $1 AND NOT is_test
          AND created_at > clock_timestamp() - make_interval(secs => $2) ${w.where}`,
      [systemId, w.seconds, ...w.values],
    );
    return rows[0]?.n ?? 0;
  }

  /**
   * Seconds until enough of the others leave the window for one more to fit: with n in
   * the window (this one included) and max allowed, the (n - max)-th oldest other.
   */
  async function windowRetryAfter(
    client: pg.PoolClient,
    systemId: string,
    notificationId: string,
    w: Window,
    n: number,
    max: number,
  ): Promise<number> {
    const offset = n - max - 1;
    const values = [systemId, w.seconds, ...w.values];
    const { rows } = await client.query<{ s: number }>(
      `SELECT GREATEST(1, ceil(extract(epoch FROM
                created_at + make_interval(secs => $2) - clock_timestamp())))::int AS s
         FROM notifications
        WHERE system_id = $1 AND NOT is_test
          AND created_at > clock_timestamp() - make_interval(secs => $2) ${w.where}
          AND id <> $${String(values.length + 1)}
        ORDER BY created_at OFFSET $${String(values.length + 2)} LIMIT 1`,
      [...values, notificationId, Math.max(offset, 0)],
    );
    // max = 0: no amount of waiting helps; a whole window is as good an answer as any.
    return max > 0 ? (rows[0]?.s ?? w.seconds) : w.seconds;
  }

  return {
    async lock(client, systemId) {
      await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
        USAGE_LIMIT_LOCK,
        systemId,
      ]);
    },

    async check(client, input) {
      const { systemId, notificationId } = input;
      const { rows } = await client.query<{
        requests_per_minute: number;
        recipient_hourly: number;
        sms_daily: number;
        email_daily: number;
        sms_used: number;
        emails_used: number;
      }>(
        `SELECT COALESCE(y.requests_per_minute_limit, $2) AS requests_per_minute,
                COALESCE(y.recipient_hourly_limit, $3) AS recipient_hourly,
                COALESCE(y.sms_daily_limit, $4) AS sms_daily,
                COALESCE(y.email_daily_limit, $5) AS email_daily,
                (COALESCE((SELECT sum(parts) FROM sms_usage_daily
                            WHERE system_id = y.id AND day = d.today), 0)
                 + COALESCE(p.sms_parts, 0))::int AS sms_used,
                (COALESCE((SELECT sum(emails) FROM usage_daily
                            WHERE system_id = y.id AND day = d.today), 0)
                 + COALESCE(p.emails, 0))::int AS emails_used
           FROM systems y
          CROSS JOIN (SELECT (clock_timestamp() AT TIME ZONE 'UTC')::date AS today) d
           LEFT JOIN usage_pending p ON p.system_id = y.id
          WHERE y.id = $1`,
        [
          systemId,
          defaults.requestsPerMinute,
          defaults.messagesPerRecipientPerHour,
          defaults.smsPartsPerDay,
          defaults.emailsPerDay,
        ],
      );
      const row = rows[0];
      if (row === undefined) throw new Error(`system ${systemId} vanished`);

      const hits: Hit[] = [];

      const minute: Window = { where: '', values: [], seconds: MINUTE };
      const perMinute = await countWindow(client, systemId, minute);
      if (perMinute > row.requests_per_minute) {
        const max = row.requests_per_minute;
        const retryAfter = await windowRetryAfter(
          client,
          systemId,
          notificationId,
          minute,
          perMinute,
          max,
        );
        hits.push({
          limit: 'requests-per-minute',
          max,
          retryAfter,
          detail:
            `Este sistema já fez ${String(max)} pedidos no último minuto, o seu limite. ` +
            `Repita dentro de ${String(retryAfter)} segundos.`,
        });
      }

      // One condition per recipient column given; the values go in as parameters.
      const columns = (
        [
          ['recipient_phone', input.recipient.phone],
          ['recipient_email', input.recipient.email],
          ['recipient_user_id', input.recipient.userId],
        ] as const
      ).filter(([, value]) => value !== null);
      if (columns.length > 0) {
        const hour: Window = {
          where: `AND (${columns.map(([column], i) => `${column} = $${String(i + 3)}`).join(' OR ')})`,
          values: columns.map(([, value]) => value),
          seconds: HOUR,
        };
        const perRecipient = await countWindow(client, systemId, hour);
        if (perRecipient > row.recipient_hourly) {
          const max = row.recipient_hourly;
          const retryAfter = await windowRetryAfter(
            client,
            systemId,
            notificationId,
            hour,
            perRecipient,
            max,
          );
          hits.push({
            limit: 'messages-per-recipient-per-hour',
            max,
            retryAfter,
            detail:
              `Este destinatário já recebeu ${String(max)} notificações deste sistema na ` +
              `última hora, o limite. Repita dentro de ${String(retryAfter)} segundos.`,
          });
        }
      }

      const warnings: LimitWarning[] = [];
      const untilMidnight = secondsUntilUtcMidnight();
      if (input.smsParts > 0) {
        const max = row.sms_daily;
        const before = row.sms_used - input.smsParts;
        if (row.sms_used > max) {
          hits.push({
            limit: 'sms-parts-per-day',
            max,
            retryAfter: untilMidnight,
            detail:
              `Este sistema chegou ao seu limite de ${quantity(max, 'parte', 'partes')} de SMS ` +
              `por dia (UTC): já usou ${String(Math.max(before, 0))} e este pedido precisa de ` +
              `${String(input.smsParts)}. O limite renova-se à meia-noite (UTC).`,
          });
        } else {
          warnings.push(...crossings('sms-parts-per-day', before, row.sms_used, max));
        }
      }
      if (input.emails > 0) {
        const max = row.email_daily;
        const before = row.emails_used - input.emails;
        if (row.emails_used > max) {
          hits.push({
            limit: 'emails-per-day',
            max,
            retryAfter: untilMidnight,
            detail:
              `Este sistema chegou ao seu limite de ${quantity(max, 'e-mail', 'e-mails')} por ` +
              'dia (UTC). O limite renova-se à meia-noite (UTC).',
          });
        } else {
          warnings.push(...crossings('emails-per-day', before, row.emails_used, max));
        }
      }

      // Of several, the one that lasts longest: retrying before it ends is pointless.
      const hit = hits.reduce<Hit | undefined>(
        (longest, h) => (longest === undefined || h.retryAfter > longest.retryAfter ? h : longest),
        undefined,
      );
      if (hit !== undefined) {
        // Rolled back with the request: no warning for it. Never the recipient.
        logger.info('notification refused: usage limit', {
          systemId,
          limit: hit.limit,
          max: hit.max,
          retryAfter: hit.retryAfter,
        });
        throw new UsageLimitError(hit.limit, hit.max, hit.retryAfter, hit.detail);
      }
      return warnings;
    },

    report(system, warnings) {
      for (const warning of warnings) {
        logger.warn('usage limit threshold reached', {
          alert: 'usage-limit',
          system: system.name,
          systemId: system.id,
          ...warning,
        });
      }
    },
  };
}
