/**
 * Enqueueing deliveries inside the caller's database transaction (ADR 0001, ADR 0002).
 *
 * pg-boss writes the job with the transaction's own client (send() with the `db`
 * option), so the job commits or rolls back with the notification: no outbox table and
 * no relay process. A job never exists without its delivery, and a stored delivery is
 * never left without its job.
 *
 * One queue per channel (installed by the migration 20261211130000_pgboss_queue). The
 * job id is the delivery id, so the same delivery cannot be enqueued twice, and the job
 * carries ids only: never a recipient or content (T4.3). One exception: an e-mail job the
 * provider refused for its hourly cap is completed and replaced by a successor with a
 * fresh id (email-worker.ts), since the delivery id is taken by the completed job.
 */
import type pg from 'pg';
import { ServiceUnavailableError } from '../http/errors.js';
import type { QueueRuntime } from './boss.js';

export const DELIVERY_QUEUES = {
  sms: 'deliver-sms',
  email: 'deliver-email',
  inapp: 'deliver-inapp',
} as const;

export type DeliveryChannel = keyof typeof DELIVERY_QUEUES;

/** The payload of a delivery job. */
export interface DeliveryJob {
  deliveryId: string;
  notificationId: string;
  channel: DeliveryChannel;
}

/**
 * A job to enqueue. The priority is a pg-boss send option, never part of the stored
 * payload; left out, the queue default (0) applies.
 */
export interface QueuedDeliveryJob extends DeliveryJob {
  priority?: number;
}

export interface DeliveryQueue {
  /** Writes one job per delivery with this client; nothing is visible until it commits. */
  enqueue(client: pg.PoolClient, jobs: readonly QueuedDeliveryJob[]): Promise<void>;
}

export function pgBossDeliveryQueue(runtime: QueueRuntime): DeliveryQueue {
  return {
    async enqueue(client, jobs) {
      if (!runtime.isStarted) {
        // The readiness check already reports this; refuse rather than wait.
        throw new ServiceUnavailableError(
          'A fila de envio não está disponível de momento. Repita o pedido dentro de instantes.',
        );
      }
      const boss = await runtime.started();
      const db = {
        executeSql: (text: string, values?: unknown[]) => client.query(text, values),
      };
      for (const { priority, ...job } of jobs) {
        const id = await boss.send(DELIVERY_QUEUES[job.channel], job, {
          id: job.deliveryId,
          db,
          ...(priority === undefined ? {} : { priority }),
        });
        if (id === null) {
          throw new Error(`pg-boss did not enqueue delivery ${job.deliveryId}`);
        }
      }
    },
  };
}
