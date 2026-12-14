/**
 * Records the webhook of a delivery status change in the same transaction as the change
 * (T1.6, ADR 0005). The state machine calls it for every applied change, so a change is
 * never committed without its webhook, even if the worker dies right after the commit:
 * delivery_events (applied = true) and webhook_dispatches are the source of truth, not the
 * in-process event bus.
 *
 * Nothing is recorded when neither the notification nor its system has a webhook URL.
 * The dispatch is queued at once only if no earlier dispatch of the same notification is
 * still pending; otherwise the dispatcher queues it when the earlier one finishes.
 */
import type { WebhookQueue } from '../../queue/webhook-queue.js';
import type { InTransactionHook } from '../deliveries/state-machine.js';
import type { WebhookRepository } from './repository.js';

export function webhookRecorder(
  repository: WebhookRepository,
  queue: WebhookQueue,
): InTransactionHook {
  return async (client, event) => {
    const url = await repository.webhookUrlFor(client, event.notificationId);
    if (url === null) return;

    await repository.lockChain(client, event.notificationId);
    const dispatchId = await repository.insertDispatch(client, {
      deliveryEventId: event.eventId,
      notificationId: event.notificationId,
      url,
    });
    const earlier = await repository.oldestPending(client, event.notificationId, dispatchId);
    if (earlier === null) {
      await queue.enqueue(client, { dispatchId, notificationId: event.notificationId });
    }
  };
}
