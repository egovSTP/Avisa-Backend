/**
 * Enqueueing webhook jobs inside the caller's transaction (T1.6, ADR 0002, ADR 0005).
 *
 * One job per webhook dispatch, the job id being the dispatch id; the job carries ids
 * only. Like delivery jobs, pg-boss writes it with the transaction's own client, so it
 * commits or rolls back with the dispatch row that it sends.
 */
import type pg from 'pg';
import type { QueueRuntime } from './boss.js';

export const WEBHOOK_QUEUE = 'webhook';
export const WEBHOOK_DEAD_LETTER_QUEUE = 'webhook-dead';

export interface WebhookJob {
  dispatchId: string;
  notificationId: string;
}

export interface WebhookQueue {
  /** Writes the job with this client. A dispatch already enqueued is left as it is. */
  enqueue(client: pg.PoolClient, job: WebhookJob): Promise<void>;
}

export function pgBossWebhookQueue(runtime: QueueRuntime): WebhookQueue {
  return {
    async enqueue(client, job) {
      // Webhooks are queued by the workers, which only run with pg-boss started.
      const boss = await runtime.started();
      const db = {
        executeSql: (text: string, values?: unknown[]) => client.query(text, values),
      };
      // null: a job with this id exists already (the dispatch is enqueued): nothing to do.
      await boss.send(WEBHOOK_QUEUE, job, { id: job.dispatchId, db });
    },
  };
}
