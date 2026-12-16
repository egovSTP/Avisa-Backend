/**
 * inbox.created: an item was stored in a person's inbox (T6.1), published in the process
 * that stored it, after the commit. Ids only: never the content. Other processes (the API
 * instances serving the stream, T6.4) learn of it through INBOX_NOTIFY_CHANNEL.
 *
 * A listener that throws or rejects is logged and does not stop the others.
 */
import type { Logger } from '../../logging/logger.js';

/**
 * The PostgreSQL channel that carries inbox.created across processes (T6.4): the inapp
 * handler (worker) NOTIFYs it in the item's own transaction, so it goes out on commit and
 * never for an item rolled back; every API instance LISTENs (listener.ts). The payload is
 * {userId, itemId} as JSON: ids only, never the content.
 */
export const INBOX_NOTIFY_CHANNEL = 'avisa_inbox';

/** What a NOTIFY on INBOX_NOTIFY_CHANNEL carries. */
export interface InboxNotice {
  userId: string;
  itemId: string;
}

export interface InboxItemCreated {
  type: 'inbox.created';
  /** Autentica sub. */
  userId: string;
  itemId: string;
}

export type InboxEventListener = (event: InboxItemCreated) => void | Promise<void>;

export interface InboxEventBus {
  /** Returns the function that unsubscribes. */
  subscribe(listener: InboxEventListener): () => void;
  publish(event: InboxItemCreated): void;
}

export function inboxEventBus(logger: Logger): InboxEventBus {
  const listeners = new Set<InboxEventListener>();
  const report = (error: unknown, event: InboxItemCreated): void => {
    logger.error('inbox event listener failed', { itemId: event.itemId, error });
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
