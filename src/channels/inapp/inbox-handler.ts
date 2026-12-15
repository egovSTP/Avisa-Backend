/**
 * The inapp channel (T6.1): stores the notification in the recipient's inbox. Stored is
 * delivered, so the handler writes the inbox item with the delivery's own transaction and
 * answers 'delivered': the item and the transition commit together, or neither does. The
 * inbox.created event goes out after the commit (afterCommit).
 *
 * The link is checked again here, against INAPP_LINK_DOMAINS as configured now (the API
 * checked it when it accepted the notification): one no longer allowed fails the delivery,
 * it is never stored.
 *
 * Never logs the content or the link.
 */
import type { InboxEventBus } from '../../modules/inbox/events.js';
import { isAllowedInappLink } from '../../modules/inbox/links.js';
import type { InboxRepository } from '../../modules/inbox/repository.js';
import type { ChannelHandler, HandlerResult } from '../handler.js';

export const INBOX_PROVIDER_STATUS = 'STORED';

export const INBOX_ERRORS = {
  /** No Autentica user id on the notification (the API requires one for inapp). */
  noRecipient: 'INAPP_NO_RECIPIENT',
  /** The link is not https on INAPP_LINK_DOMAINS. */
  linkNotAllowed: 'INAPP_LINK_NOT_ALLOWED',
} as const;

export interface InboxHandlerDeps {
  repository: InboxRepository;
  events: InboxEventBus;
  /** INAPP_LINK_DOMAINS. */
  linkDomains: readonly string[];
}

export function inboxHandler(deps: InboxHandlerDeps): ChannelHandler {
  return {
    channel: 'inapp',
    async send(delivery, { db }): Promise<HandlerResult> {
      if (db === undefined) {
        throw new Error('the inbox handler needs the delivery transaction (SendOptions.db)');
      }
      const userId = delivery.recipient.userId;
      if (userId === null || userId === '') {
        return { outcome: 'failed', errorCode: INBOX_ERRORS.noRecipient };
      }
      const { inappTitle, inappBody, inappLink } = delivery.content;
      if (inappBody === null) {
        // The processor fails a delivery whose content was purged before calling us.
        throw new Error('inapp delivery without a body');
      }
      if (inappLink !== null && !isAllowedInappLink(inappLink, deps.linkDomains)) {
        return { outcome: 'failed', errorCode: INBOX_ERRORS.linkNotAllowed };
      }
      const item = await deps.repository.insert(db, {
        userId,
        notificationId: delivery.notificationId,
        systemId: delivery.systemId,
        title: inappTitle,
        body: inappBody,
        link: inappLink,
        priority: delivery.highPriority ? 'high' : 'normal',
      });
      return {
        outcome: 'delivered',
        providerStatus: INBOX_PROVIDER_STATUS,
        afterCommit: () => {
          deps.events.publish({ type: 'inbox.created', userId, itemId: item.id });
        },
      };
    },
  };
}
