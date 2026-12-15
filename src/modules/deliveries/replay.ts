/**
 * Replay of failed deliveries by an operator (T4.4, ADR 0008), e.g. after a Unitel or SMTP
 * outage that outlasted every retry.
 *
 * preview() lists what a filter would replay and what it leaves out, and why; replay()
 * does it. Each delivery is replayed in a transaction of its own: the state machine moves
 * it failed -> queued (a replayed event that names the operator and the reason), its
 * webhook is recorded, and a new job goes in its channel's queue. The job gets a fresh id:
 * the delivery's first job is still in pg-boss (failed, or in the dead letter queue).
 *
 * Never replayed, so that nothing is sent twice and nothing is sent that cannot be:
 *   provider-may-have-it  a provider reference or an ambiguous attempt: the provider may
 *                         have the message already (CLAUDE.md rule 4)
 *   content-purged        the retention purge (T4.3) removed what there was to send
 *   system-not-active     the system was suspended or retired since
 *   suppressed            an e-mail whose address is on the suppression list now
 *
 * A replay is not counted against the system's daily limits (T4.2): the notification was
 * accepted under them already. Its usage is counted when the provider accepts it.
 */
import type pg from 'pg';
import { withTransaction } from '../../db/transaction.js';
import type { Logger } from '../../logging/logger.js';
import type { QueueRuntime } from '../../queue/boss.js';
import {
  DELIVERY_QUEUES,
  type DeliveryChannel,
  type DeliveryJob,
} from '../../queue/delivery-queue.js';
import type { DeliveryStateMachine, ReopenResult } from './state-machine.js';

export const REPLAY_MAX = 5_000;

export type ExclusionReason =
  'provider-may-have-it' | 'content-purged' | 'system-not-active' | 'suppressed';

export interface ReplayFilter {
  /** failed_at at or after this. */
  since: Date;
  /** failed_at before this. */
  until: Date;
  channel?: DeliveryChannel;
  /** Only these last error codes (deliveries.last_error), e.g. UNITEL_HTTP_503. */
  errorCodes?: readonly string[];
  systemId?: string;
  /** Most deliveries replayed by one run; at most REPLAY_MAX. */
  limit: number;
}

export interface ReplayCandidate {
  deliveryId: string;
  notificationId: string;
  channel: DeliveryChannel;
  systemName: string;
  lastError: string | null;
  failedAt: Date;
}

export interface ReplayPreview {
  /** In order of failure, oldest first, at most filter.limit. */
  eligible: ReplayCandidate[];
  /** Eligible deliveries beyond the limit: a further run replays them. */
  beyondLimit: number;
  excluded: Partial<Record<ExclusionReason, number>>;
}

export interface ReplayResult {
  replayed: number;
  /** Changed between the preview and the replay (no longer failed, or taken). */
  skipped: number;
}

export interface Replayer {
  preview(filter: ReplayFilter): Promise<ReplayPreview>;
  replay(filter: ReplayFilter, by: { operator: string; reason: string }): Promise<ReplayResult>;
}

/** The event detail: short, one line, no content or recipient. */
export function replayDetail(operator: string, reason: string): string {
  const clean = (text: string) => text.replace(/\s+/g, ' ').trim();
  return `replayed by ${clean(operator)}: ${clean(reason)}`.slice(0, 200);
}

interface CandidateRow {
  id: string;
  notification_id: string;
  channel: DeliveryChannel;
  system_name: string;
  last_error: string | null;
  failed_at: Date;
}

/** Failed deliveries matching the filter, each with why it is excluded (null: eligible). */
const CANDIDATES = `
  WITH candidates AS (
    SELECT d.id, d.notification_id, d.channel, s.name AS system_name, d.last_error, d.failed_at,
           CASE
             WHEN d.provider_reference IS NOT NULL OR d.ambiguous_attempts > 0
               THEN 'provider-may-have-it'
             WHEN c.notification_id IS NULL OR c.purged_at IS NOT NULL THEN 'content-purged'
             WHEN s.status <> 'active' THEN 'system-not-active'
             WHEN d.channel = 'email' AND EXISTS (
                    SELECT 1 FROM email_suppressions es
                     WHERE es.address = n.recipient_email AND es.removed_at IS NULL)
               THEN 'suppressed'
           END AS excluded
      FROM deliveries d
      JOIN notifications n ON n.id = d.notification_id
      JOIN systems s ON s.id = n.system_id
      LEFT JOIN notification_contents c ON c.notification_id = n.id
     WHERE d.status = 'failed'
       AND d.failed_at >= $1 AND d.failed_at < $2
       AND ($3::channel IS NULL OR d.channel = $3::channel)
       AND ($4::text[] IS NULL OR d.last_error = ANY($4::text[]))
       AND ($5::uuid IS NULL OR n.system_id = $5::uuid)
  )`;

function params(filter: ReplayFilter): unknown[] {
  return [
    filter.since,
    filter.until,
    filter.channel ?? null,
    filter.errorCodes === undefined || filter.errorCodes.length === 0 ? null : filter.errorCodes,
    filter.systemId ?? null,
  ];
}

export function deliveryReplayer(deps: {
  pool: pg.Pool;
  stateMachine: DeliveryStateMachine;
  queue: QueueRuntime;
  logger: Logger;
}): Replayer {
  const { pool, stateMachine, logger } = deps;

  async function preview(filter: ReplayFilter): Promise<ReplayPreview> {
    if (!(filter.limit >= 1 && filter.limit <= REPLAY_MAX)) {
      throw new RangeError(`limit must be between 1 and ${String(REPLAY_MAX)}`);
    }
    const values = params(filter);
    const eligible = await pool.query<CandidateRow>(
      `${CANDIDATES}
       SELECT id, notification_id, channel, system_name, last_error, failed_at
         FROM candidates WHERE excluded IS NULL
        ORDER BY failed_at, id
        LIMIT $6`,
      [...values, filter.limit],
    );
    const counts = await pool.query<{ excluded: ExclusionReason | null; n: number }>(
      `${CANDIDATES}
       SELECT excluded, count(*)::int AS n FROM candidates GROUP BY excluded`,
      values,
    );
    const excluded: Partial<Record<ExclusionReason, number>> = {};
    let eligibleTotal = 0;
    for (const row of counts.rows) {
      if (row.excluded === null) eligibleTotal = row.n;
      else excluded[row.excluded] = row.n;
    }
    return {
      eligible: eligible.rows.map((row) => ({
        deliveryId: row.id,
        notificationId: row.notification_id,
        channel: row.channel,
        systemName: row.system_name,
        lastError: row.last_error,
        failedAt: row.failed_at,
      })),
      beyondLimit: Math.max(eligibleTotal - eligible.rows.length, 0),
      excluded,
    };
  }

  async function replayOne(candidate: ReplayCandidate, detail: string): Promise<ReopenResult> {
    const boss = await deps.queue.started();
    const result = await withTransaction(pool, async (client) => {
      const reopened = await stateMachine.reopenIn(client, {
        deliveryId: candidate.deliveryId,
        detail,
      });
      if (reopened.kind !== 'applied') return reopened;
      const job: DeliveryJob = {
        deliveryId: candidate.deliveryId,
        notificationId: candidate.notificationId,
        channel: candidate.channel,
      };
      const id = await boss.send(DELIVERY_QUEUES[candidate.channel], job, {
        db: { executeSql: (text: string, values?: unknown[]) => client.query(text, values) },
      });
      if (id === null) throw new Error(`pg-boss did not enqueue delivery ${candidate.deliveryId}`);
      return reopened;
    });
    if (result.kind === 'applied') {
      stateMachine.publish([{ kind: 'applied', event: result.event }]);
    }
    return result;
  }

  return {
    preview,
    async replay(filter, by) {
      const detail = replayDetail(by.operator, by.reason);
      const { eligible } = await preview(filter);
      let replayed = 0;
      let skipped = 0;
      for (const candidate of eligible) {
        const result = await replayOne(candidate, detail);
        if (result.kind === 'applied') replayed++;
        else skipped++;
      }
      logger.info('failed deliveries replayed', {
        replayed,
        skipped,
        operator: by.operator,
        channel: filter.channel ?? null,
        since: filter.since.toISOString(),
        until: filter.until.toISOString(),
      });
      return { replayed, skipped };
    },
  };
}
