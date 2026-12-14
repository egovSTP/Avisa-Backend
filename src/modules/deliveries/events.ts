/**
 * Domain events: one per status change of a delivery, published in-process after the
 * change has committed.
 *
 * In-process means a crash between the commit and a listener's work loses that
 * listener's reaction; the change itself and its delivery_events row are safe. Work that
 * must not be lost does not listen here: webhooks (T1.6) are recorded in the change's own
 * transaction instead (StateMachineDeps.inTransaction, ADR 0005).
 */
import type { Logger } from '../../logging/logger.js';
import type { DeliveryChannel } from '../../queue/delivery-queue.js';
import type { DeliveryStatus } from '../notifications/schemas.js';

export interface DeliveryStatusChanged {
  /** The delivery_events row that records it. */
  eventId: string;
  deliveryId: string;
  notificationId: string;
  systemId: string;
  channel: DeliveryChannel;
  from: DeliveryStatus;
  to: DeliveryStatus;
  /** When it happened (the provider's clock, if it gave one). */
  occurredAt: Date;
  providerStatus: string | null;
  errorCode: string | null;
  parts: number | null;
}

export type DeliveryEventListener = (event: DeliveryStatusChanged) => void | Promise<void>;

export interface DeliveryEventBus {
  /** Returns a function that removes the listener. */
  subscribe(listener: DeliveryEventListener): () => void;
  publish(event: DeliveryStatusChanged): void;
}

/** A failing listener is logged; it never breaks the worker or the other listeners. */
export function deliveryEventBus(logger: Logger): DeliveryEventBus {
  const listeners = new Set<DeliveryEventListener>();
  const report = (error: unknown, event: DeliveryStatusChanged): void => {
    logger.error('delivery event listener failed', {
      deliveryId: event.deliveryId,
      to: event.to,
      error,
    });
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish(event) {
      for (const listener of listeners) {
        try {
          void Promise.resolve(listener(event)).catch((error: unknown) => {
            report(error, event);
          });
        } catch (error) {
          report(error, event);
        }
      }
    },
  };
}
