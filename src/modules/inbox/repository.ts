/**
 * The inbox items (T6.1): written by the inapp channel inside its delivery's transaction.
 * Reading, counting and marking as read come with the /me API (T6.3).
 */
import type pg from 'pg';

export type InboxPriority = 'normal' | 'high';

export interface NewInboxItem {
  userId: string;
  notificationId: string;
  systemId: string;
  title: string | null;
  body: string;
  link: string | null;
  priority: InboxPriority;
}

export interface InboxRepository {
  /**
   * Stores the item, or finds the one already stored for this notification and person (a
   * run repeated after its commit was lost): never two. `created` is false in that case.
   */
  insert(client: pg.PoolClient, item: NewInboxItem): Promise<{ id: string; created: boolean }>;
}

export function pgInboxRepository(): InboxRepository {
  return {
    async insert(client, item) {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO inbox_items (user_id, notification_id, system_id, title, body, link, priority)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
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
  };
}
