/**
 * The inapp channel (T6.1): stores the notification in the recipient's inbox. Stored is
 * delivered, so the handler writes the inbox item with the delivery's own transaction and
 * answers 'delivered': the item and the transition commit together, or neither does. The
 * inbox.created event goes out after the commit (afterCommit), in this process; the
 * NOTIFY on avisa_inbox that reaches the API instances (T6.4) is sent in the same
 * transaction, so PostgreSQL delivers it on commit.
 *
 * The link is checked again here, against INAPP_LINK_DOMAINS as configured now (the API
 * checked it when it accepted the notification): one no longer allowed fails the delivery,
 * it is never stored.
 *
 * A group (T6.2) fans out here, in the worker, never in the request:
 *   1. its members are resolved from Autentica (groups/resolver.ts, cached a few minutes).
 *      Keycloak unreachable: 'retry'. No such client or role: 'failed' with
 *      GROUP_CLIENT_NOT_FOUND or GROUP_ROLE_NOT_FOUND. Nobody in it: 'failed' with
 *      GROUP_EMPTY, never 'delivered'.
 *   2. one inbox item per member, in chunks of `chunkSize`, each chunk in a transaction of
 *      its own that commits at once (inbox.created goes out per chunk). The delivery stays
 *      locked by the processor meanwhile, so no other run starts on it and the retention
 *      purge waits for it. A run cut short (crash, expiry, abort) keeps the chunks already
 *      committed, and the next run skips the people who already have their item: the
 *      fan-out resumes. The inbox items are the record of who got it: the member list is
 *      never stored.
 *   3. 'delivered', with the number of people who have the item recorded on the delivery
 *      (recipient_count) in the delivery's transaction.
 * So, unlike a single person's item, a group's items may be in inboxes before the delivery
 * is marked delivered (ADR 0010).
 *
 * A confidential message (T9.2) reaches one person, never a group: its title, body and link
 * are sealed again for the item (AES-256-GCM, bound to the notification and the person),
 * and nothing of them is stored in clear. Without CONTENT_ENCRYPTION_KEY: 'retry'
 * (CONTENT_KEY_UNAVAILABLE).
 *
 * Never logs the content, the link, or who is in a group.
 */
import type pg from 'pg';
import { aad, seal, type ContentKeyring } from '../../modules/confidential/content-cipher.js';
import { withTransaction } from '../../db/transaction.js';
import type { Logger } from '../../logging/logger.js';
import type { GroupResolver } from '../../modules/groups/resolver.js';
import type { InboxEventBus } from '../../modules/inbox/events.js';
import { isAllowedInappLink } from '../../modules/inbox/links.js';
import type { InboxRepository, NewInboxItem } from '../../modules/inbox/repository.js';
import type { ChannelHandler, DeliveryToSend, HandlerResult } from '../handler.js';

export const INBOX_PROVIDER_STATUS = 'STORED';

export const INBOX_ERRORS = {
  /** No Autentica user id or group on the notification (the API requires one for inapp). */
  noRecipient: 'INAPP_NO_RECIPIENT',
  /** The link is not https on INAPP_LINK_DOMAINS. */
  linkNotAllowed: 'INAPP_LINK_NOT_ALLOWED',
  /** A group notification, but this worker has no Autentica Admin API client. */
  groupsNotConfigured: 'GROUPS_NOT_CONFIGURED',
  /** Keycloak could not be read: retried. */
  groupResolverUnavailable: 'GROUP_RESOLVER_UNAVAILABLE',
  /** No Keycloak client has the system's clientId. */
  groupClientNotFound: 'GROUP_CLIENT_NOT_FOUND',
  /** The system's Keycloak client has no such role. */
  groupRoleNotFound: 'GROUP_ROLE_NOT_FOUND',
  /** Nobody of the institution holds the role. */
  groupEmpty: 'GROUP_EMPTY',
  /** A confidential item, but this worker has no CONTENT_ENCRYPTION_KEY: retried. */
  contentKeyUnavailable: 'CONTENT_KEY_UNAVAILABLE',
  /** A confidential notification to a group: never accepted, never delivered. */
  confidentialGroup: 'CONFIDENTIAL_GROUP',
} as const;

export const DEFAULT_FANOUT_CHUNK_SIZE = 250;

export interface InboxGroupDeps {
  resolver: GroupResolver;
  /** Each chunk of a fan-out commits on a connection of its own. */
  pool: pg.Pool;
  /** Inbox items per chunk (GROUP_FANOUT_CHUNK_SIZE). */
  chunkSize?: number;
  logger: Logger;
}

export interface InboxHandlerDeps {
  repository: InboxRepository;
  events: InboxEventBus;
  /** INAPP_LINK_DOMAINS. */
  linkDomains: readonly string[];
  /** Group recipients (T6.2); without it a group delivery fails (GROUPS_NOT_CONFIGURED). */
  groups?: InboxGroupDeps;
  /** Seals confidential items (T9.2). */
  contentKeyring?: ContentKeyring | null;
}

type Group = NonNullable<DeliveryToSend['recipient']['group']>;

export function inboxHandler(deps: InboxHandlerDeps): ChannelHandler {
  async function fanOut(
    delivery: DeliveryToSend,
    group: Group,
    item: { title: string | null; body: string; link: string | null; priority: 'normal' | 'high' },
    db: pg.PoolClient,
    signal: AbortSignal,
  ): Promise<HandlerResult> {
    const groups = deps.groups;
    if (groups === undefined) {
      return { outcome: 'failed', errorCode: INBOX_ERRORS.groupsNotConfigured };
    }
    const where = {
      deliveryId: delivery.deliveryId,
      role: group.role,
      institution: group.institutionId,
    };
    let resolution;
    try {
      resolution = await groups.resolver.resolve(group);
    } catch (error) {
      groups.logger.warn('could not resolve a group recipient', { ...where, error });
      return { outcome: 'retry', errorCode: INBOX_ERRORS.groupResolverUnavailable };
    }
    if (resolution.kind === 'client-not-found') {
      return { outcome: 'failed', errorCode: INBOX_ERRORS.groupClientNotFound };
    }
    if (resolution.kind === 'role-not-found') {
      return { outcome: 'failed', errorCode: INBOX_ERRORS.groupRoleNotFound };
    }
    const members = resolution.userIds;
    if (members.length === 0) {
      // Members of an earlier, interrupted run keep their item; it reached them.
      const already = await deps.repository.countForNotification(db, delivery.notificationId);
      await deps.repository.recordRecipientCount(db, delivery.deliveryId, already);
      if (already === 0) return { outcome: 'failed', errorCode: INBOX_ERRORS.groupEmpty };
      return { outcome: 'delivered', providerStatus: INBOX_PROVIDER_STATUS };
    }

    const chunkSize = Math.max(1, groups.chunkSize ?? DEFAULT_FANOUT_CHUNK_SIZE);
    let created = 0;
    for (let start = 0; start < members.length; start += chunkSize) {
      // Stopped (job expired, shutdown): what is committed stays; the next run resumes.
      signal.throwIfAborted();
      const chunk = members.slice(start, start + chunkSize);
      const stored = await withTransaction(groups.pool, async (client) => {
        const rows = await deps.repository.insertMany(client, {
          ...item,
          userIds: chunk,
          notificationId: delivery.notificationId,
          systemId: delivery.systemId,
        });
        await deps.repository.announce(
          client,
          rows.map((row) => ({ userId: row.userId, itemId: row.id })),
        );
        return rows;
      });
      created += stored.length;
      for (const { id, userId } of stored) {
        deps.events.publish({ type: 'inbox.created', userId, itemId: id });
      }
    }

    const count = await deps.repository.countForNotification(db, delivery.notificationId);
    await deps.repository.recordRecipientCount(db, delivery.deliveryId, count);
    groups.logger.info('group notification stored in the inboxes', {
      ...where,
      members: members.length,
      created,
      recipients: count,
    });
    return { outcome: 'delivered', providerStatus: INBOX_PROVIDER_STATUS };
  }

  return {
    channel: 'inapp',
    async send(delivery, { db, signal }): Promise<HandlerResult> {
      if (db === undefined) {
        throw new Error('the inbox handler needs the delivery transaction (SendOptions.db)');
      }
      const { userId, group } = delivery.recipient;
      const person = userId === null || userId === '' ? null : userId;
      if (person === null && (group === undefined || group === null)) {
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
      const content = {
        title: inappTitle,
        body: inappBody,
        link: inappLink,
        priority: delivery.highPriority ? ('high' as const) : ('normal' as const),
      };
      if (person === null) {
        if (group == null) throw new Error('unreachable: checked above');
        if (delivery.confidential) {
          return { outcome: 'failed', errorCode: INBOX_ERRORS.confidentialGroup };
        }
        return fanOut(delivery, group, content, db, signal);
      }
      let stored: Omit<NewInboxItem, 'userId' | 'notificationId' | 'systemId'> = content;
      if (delivery.confidential) {
        const keyring = deps.contentKeyring ?? null;
        if (keyring === null) {
          return { outcome: 'retry', errorCode: INBOX_ERRORS.contentKeyUnavailable };
        }
        stored = {
          title: null,
          body: null,
          link: null,
          priority: content.priority,
          sealed: seal(keyring, aad.inboxItem(delivery.notificationId, person), {
            title: content.title,
            body: content.body,
            link: content.link,
          }),
        };
      }
      const item = await deps.repository.insert(db, {
        ...stored,
        userId: person,
        notificationId: delivery.notificationId,
        systemId: delivery.systemId,
      });
      await deps.repository.recordRecipientCount(db, delivery.deliveryId, 1);
      // Goes out when the delivery's transaction commits (T6.4). A repeated run announces
      // the same item again: the stream sends each item once.
      await deps.repository.announce(db, [{ userId: person, itemId: item.id }]);
      return {
        outcome: 'delivered',
        providerStatus: INBOX_PROVIDER_STATUS,
        afterCommit: () => {
          deps.events.publish({ type: 'inbox.created', userId: person, itemId: item.id });
        },
      };
    },
  };
}
