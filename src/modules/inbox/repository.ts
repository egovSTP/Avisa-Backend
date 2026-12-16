/**
 * The inbox items (T6.1): written by the inapp channel inside its delivery's transaction,
 * or, for a group (T6.2), in chunks of their own while the delivery is held.
 * Reading, counting and marking as read come with the /me API (T6.3).
 */
import type pg from 'pg';
import type { Sealed } from '../confidential/content-cipher.js';
import { INBOX_NOTIFY_CHANNEL, type InboxNotice } from './events.js';

export type InboxPriority = 'normal' | 'high';

export interface NewInboxItem {
  userId: string;
  notificationId: string;
  systemId: string;
  title: string | null;
  /** Null only for a confidential item (sealed holds it). */
  body: string | null;
  link: string | null;
  priority: InboxPriority;
  /**
   * A confidential item (T9.2): title, body and link sealed under CONTENT_ENCRYPTION_KEY,
   * and null in clear. Never for a group.
   */
  sealed?: Sealed | null;
}

/** The same item for many people: a chunk of a group's fan-out. */
export type NewInboxItems = Omit<NewInboxItem, 'userId'> & { userIds: readonly string[] };

export interface InboxRepository {
  /**
   * Stores the item, or finds the one already stored for this notification and person (a
   * run repeated after its commit was lost): never two. `created` is false in that case.
   */
  insert(client: pg.PoolClient, item: NewInboxItem): Promise<{ id: string; created: boolean }>;
  /**
   * Stores one item per person, skipping those who already have one for this notification
   * (a fan-out resumed after a crash). Returns the items created now.
   */
  insertMany(
    client: pg.PoolClient,
    items: NewInboxItems,
  ): Promise<{ id: string; userId: string }[]>;
  /** How many people have an item for the notification. */
  countForNotification(client: pg.PoolClient, notificationId: string): Promise<number>;
  /** Records on the delivery how many people it reached (T6.2). */
  recordRecipientCount(client: pg.PoolClient, deliveryId: string, count: number): Promise<void>;
  /**
   * NOTIFYs INBOX_NOTIFY_CHANNEL once per item, in the client's transaction: PostgreSQL
   * delivers them when it commits, and drops them if it rolls back (T6.4).
   */
  announce(client: pg.PoolClient, notices: readonly InboxNotice[]): Promise<void>;
}

export function pgInboxRepository(): InboxRepository {
  return {
    async insert(client, item) {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO inbox_items (user_id, notification_id, system_id, title, body, link, priority,
                                  confidential, sealed, key_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::bytea IS NOT NULL, $8, $9)
         ON CONFLICT (notification_id, user_id) DO NOTHING
         RETURNING id`,
        [
          item.userId,
          item.notificationId,
          item.systemId,
          item.title,
          item.body,
          item.link,
          item.priority,
          item.sealed?.data ?? null,
          item.sealed?.keyId ?? null,
        ],
      );
      const created = inserted.rows[0];
      if (created !== undefined) return { id: created.id, created: true };
      const existing = await client.query<{ id: string }>(
        'SELECT id FROM inbox_items WHERE notification_id = $1 AND user_id = $2',
        [item.notificationId, item.userId],
      );
      const row = existing.rows[0];
      if (row === undefined) throw new Error('inbox item neither inserted nor found');
      return { id: row.id, created: false };
    },

    async insertMany(client, items) {
      if (items.userIds.length === 0) return [];
      const { rows } = await client.query<{ id: string; user_id: string }>(
        `INSERT INTO inbox_items (user_id, notification_id, system_id, title, body, link, priority)
         SELECT u.user_id, $2, $3, $4, $5, $6, $7
           FROM unnest($1::text[]) WITH ORDINALITY AS u (user_id, n)
          ORDER BY u.n
         ON CONFLICT (notification_id, user_id) DO NOTHING
         RETURNING id, user_id`,
        [
          items.userIds,
          items.notificationId,
          items.systemId,
          items.title,
          items.body,
          items.link,
          items.priority,
        ],
      );
      return rows.map((row) => ({ id: row.id, userId: row.user_id }));
    },

    async countForNotification(client, notificationId) {
      const { rows } = await client.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM inbox_items WHERE notification_id = $1',
        [notificationId],
      );
      return rows[0]?.count ?? 0;
    },

    async recordRecipientCount(client, deliveryId, count) {
      await client.query(
        'UPDATE deliveries SET recipient_count = $2, updated_at = now() WHERE id = $1',
        [deliveryId, count],
      );
    },

    async announce(client, notices) {
      if (notices.length === 0) return;
      await client.query(
        `SELECT pg_notify($1, json_build_object('userId', n.user_id, 'itemId', n.item_id)::text)
           FROM unnest($2::text[], $3::uuid[]) AS n (user_id, item_id)`,
        [INBOX_NOTIFY_CHANNEL, notices.map((n) => n.userId), notices.map((n) => n.itemId)],
      );
    },
  };
}
