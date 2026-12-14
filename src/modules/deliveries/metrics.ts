/**
 * Delivery counters per channel, for monitoring (T4.4 exposes them as /metrics).
 *
 * Each process counts what it did: the API counts `queued` (accepted notifications), the
 * workers count status changes and retries. They are counters since the process
 * started, the way Prometheus expects them; sum them over processes.
 */
import type { DeliveryChannel } from '../../queue/delivery-queue.js';

export const DELIVERY_COUNTERS = ['queued', 'sent', 'delivered', 'failed', 'retries'] as const;
export type DeliveryCounter = (typeof DELIVERY_COUNTERS)[number];

export type DeliveryMetricsSnapshot = Record<DeliveryChannel, Record<DeliveryCounter, number>>;

export interface DeliveryMetrics {
  increment(channel: DeliveryChannel, counter: DeliveryCounter, by?: number): void;
  snapshot(): DeliveryMetricsSnapshot;
}

const CHANNELS: readonly DeliveryChannel[] = ['sms', 'email', 'inapp'];

export function deliveryMetrics(): DeliveryMetrics {
  const zero = (): Record<DeliveryCounter, number> =>
    Object.fromEntries(DELIVERY_COUNTERS.map((counter) => [counter, 0])) as Record<
      DeliveryCounter,
      number
    >;
  const counts = Object.fromEntries(
    CHANNELS.map((channel) => [channel, zero()]),
  ) as DeliveryMetricsSnapshot;

  return {
    increment(channel, counter, by = 1) {
      counts[channel][counter] += by;
    },
    snapshot() {
      return Object.fromEntries(
        CHANNELS.map((channel) => [channel, { ...counts[channel] }]),
      ) as DeliveryMetricsSnapshot;
    },
  };
}
