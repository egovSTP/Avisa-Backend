/**
 * Reading and changing a person's own inbox (T6.3). Every query is bound to the person
 * (user_id) and, for a State portal, to its system: an item outside that scope is
 * treated as if it did not exist. Removed items (deleted_at) are never shown again.
 */
import type pg from 'pg';
import type { Sealed } from '../confidential/content-cipher.js';
import type { InboxPriority } from './repository.js';

/** Whose inbox, and which part of it. */
export interface InboxScope {
  userId: string;
  /** A State portal: only what its system sent. Unset on Avisa-Frontend. */
  systemId?: string;
}

/** Keyset position: the last item's created_at (microseconds since the epoch) and id. */
export interface InboxCursor {
  createdAtMicros: bigint;
  id: string;
}

export interface InboxPageQuery {
  /** A system key (systems.name); an unknown one matches nothing. */
  system?: string;
  unreadOnly: boolean;
  after: InboxCursor | null;
  limit: number;
}

export interface InboxRow {
  id: string;
  systemKey: string;
  systemDisplayName: string;
  title: string | null;
  body: string | null;
  link: string | null;
  priority: InboxPriority;
  createdAt: Date;
  readAt: Date | null;
  /** Exact, for the cursor: a Date keeps only milliseconds. */
  createdAtMicros: bigint;
  /** A confidential item (T9.2): title, body and link are null here; never the sealed bytes. */
  confidential: boolean;
  /** When its owner first opened it (confidential only). */
  openedAt: Date | null;
  /** Its content was purged (retention). */
  expired: boolean;
}

/** A confidential item's sealed content, and what it is bound to. */
export interface SealedItem {
  notificationId: string;
  userId: string;
  sealed: Sealed;
}

export interface MeInboxRepository {
  /** Newest first; at most limit + 1 rows, so the caller knows there is a next page. */
  page(scope: InboxScope, query: InboxPageQuery): Promise<InboxRow[]>;
  /** Unread, not removed, by system key. */
  unreadBySystem(scope: InboxScope): Promise<Map<string, number>>;
  /** False when there is no such item in scope (or it was removed). */
  markRead(scope: InboxScope, id: string): Promise<boolean>;
  /** Returns how many items became read. */
  markAllRead(scope: InboxScope, system: string | undefined): Promise<number>;
  /** False when there is no such item in scope; true again for one removed already. */
  remove(scope: InboxScope, id: string): Promise<boolean>;
  /** The item, when it is in scope and not removed (T6.4). */
  item(scope: InboxScope, id: string): Promise<InboxRow | undefined>;
  /**
   * Items in scope, not removed, that come after `afterId` in the inbox's order
   * (created_at, id): at most `limit`, the newest ones, oldest first (T6.4). Nothing
   * when `afterId` is not one of this person's items.
   */
  after(scope: InboxScope, afterId: string, limit: number): Promise<InboxRow[]>;
  /** The newest item's id in scope, removed or not; null for an empty inbox (T6.4). */
  newestId(scope: InboxScope): Promise<string | null>;
  /** A confidential item's sealed content, in scope and not removed or purged (T9.2). */
  sealedItem(scope: InboxScope, id: string): Promise<SealedItem | undefined>;
  /**
   * Records the first opening of a confidential item (and reads it): opened_at and read_at
   * keep their first value. The item's dates as they are now.
   */
  markOpened(
    scope: InboxScope,
    id: string,
  ): Promise<{ openedAt: Date; readAt: Date | null } | undefined>;
}

interface PageRow {
  id: string;
  system_key: string;
  system_display_name: string;
  title: string | null;
  body: string | null;
  link: string | null;
  priority: InboxPriority;
  created_at: Date;
  read_at: Date | null;
  created_at_us: string;
  confidential: boolean;
  opened_at: Date | null;
  expired: boolean;
}

/** The scope's system, and the optional system key filter, as SQL on alias i. */
const IN_SCOPE = `i.user_id = $1
  AND ($2::uuid IS NULL OR i.system_id = $2)`;
const SYSTEM_FILTER = (param: string) =>
  `(${param}::text IS NULL OR i.system_id = (SELECT id FROM systems WHERE name = ${param}))`;

const ROW_COLUMNS = `i.id, y.name AS system_key, y.display_name AS system_display_name,
       i.title, i.body, i.link, i.priority, i.created_at, i.read_at,
       (extract(epoch FROM i.created_at) * 1000000)::bigint::text AS created_at_us,
       i.confidential, i.opened_at, i.purged_at IS NOT NULL AS expired`;

function toRow(row: PageRow): InboxRow {
  return {
    id: row.id,
    systemKey: row.system_key,
    systemDisplayName: row.system_display_name,
    title: row.title,
    body: row.body,
    link: row.link,
    priority: row.priority,
    createdAt: row.created_at,
    readAt: row.read_at,
    createdAtMicros: BigInt(row.created_at_us),
    confidential: row.confidential,
    openedAt: row.opened_at,
    expired: row.expired,
  };
}

export function pgMeInboxRepository(pool: Pick<pg.Pool, 'query'>): MeInboxRepository {
  return {
    async page(scope, query) {
      const { rows } = await pool.query<PageRow>(
        `SELECT ${ROW_COLUMNS}
           FROM inbox_items i
           JOIN systems y ON y.id = i.system_id
          WHERE ${IN_SCOPE}
            AND i.deleted_at IS NULL
            AND ${SYSTEM_FILTER('$3')}
            AND (NOT $4::boolean OR i.read_at IS NULL)
            AND ($5::bigint IS NULL
                 OR (i.created_at, i.id)
                    < ('epoch'::timestamptz + $5::bigint * interval '1 microsecond', $6::uuid))
          ORDER BY i.created_at DESC, i.id DESC
          LIMIT $7`,
        [
          scope.userId,
          scope.systemId ?? null,
          query.system ?? null,
          query.unreadOnly,
          query.after?.createdAtMicros.toString() ?? null,
          query.after?.id ?? null,
          query.limit + 1,
        ],
      );
      return rows.map(toRow);
    },

    async unreadBySystem(scope) {
      // Counted on the index alone (user_id, read_at, deleted_at, system_id); the few
      // systems' names are joined after.
      const { rows } = await pool.query<{ name: string; count: number }>(
        `SELECT y.name, c.count
           FROM (SELECT i.system_id, count(*)::int AS count
                   FROM inbox_items i
                  WHERE ${IN_SCOPE}
                    AND i.read_at IS NULL
                    AND i.deleted_at IS NULL
                  GROUP BY i.system_id) c
           JOIN systems y ON y.id = c.system_id`,
        [scope.userId, scope.systemId ?? null],
      );
      return new Map(rows.map((row) => [row.name, row.count]));
    },

    async markRead(scope, id) {
      // Idempotent: an item read already keeps its first read_at, and is not rewritten.
      const { rows } = await pool.query<{ found: boolean }>(
        `WITH target AS (
           SELECT i.id, i.read_at FROM inbox_items i
            WHERE i.id = $3 AND ${IN_SCOPE} AND i.deleted_at IS NULL
         ), updated AS (
           UPDATE inbox_items u SET read_at = now()
             FROM target t
            WHERE u.id = t.id AND t.read_at IS NULL AND u.read_at IS NULL
           RETURNING u.id
         )
         SELECT EXISTS (SELECT 1 FROM target) AS found`,
        [scope.userId, scope.systemId ?? null, id],
      );
      return rows[0]?.found === true;
    },

    async markAllRead(scope, system) {
      const result = await pool.query(
        `UPDATE inbox_items i SET read_at = now()
          WHERE ${IN_SCOPE}
            AND i.read_at IS NULL
            AND i.deleted_at IS NULL
            AND ${SYSTEM_FILTER('$3')}`,
        [scope.userId, scope.systemId ?? null, system ?? null],
      );
      return result.rowCount ?? 0;
    },

    async remove(scope, id) {
      // Idempotent: removing an item removed already (a retried request) succeeds again.
      const { rows } = await pool.query<{ found: boolean }>(
        `WITH target AS (
           SELECT i.id, i.deleted_at FROM inbox_items i WHERE i.id = $3 AND ${IN_SCOPE}
         ), updated AS (
           UPDATE inbox_items u SET deleted_at = now()
             FROM target t
            WHERE u.id = t.id AND t.deleted_at IS NULL AND u.deleted_at IS NULL
           RETURNING u.id
         )
         SELECT EXISTS (SELECT 1 FROM target) AS found`,
        [scope.userId, scope.systemId ?? null, id],
      );
      return rows[0]?.found === true;
    },

    async item(scope, id) {
      const { rows } = await pool.query<PageRow>(
        `SELECT ${ROW_COLUMNS}
           FROM inbox_items i
           JOIN systems y ON y.id = i.system_id
          WHERE i.id = $3 AND ${IN_SCOPE} AND i.deleted_at IS NULL`,
        [scope.userId, scope.systemId ?? null, id],
      );
      const row = rows[0];
      return row === undefined ? undefined : toRow(row);
    },

    async after(scope, afterId, limit) {
      // The position is the person's own item (any system, removed or not): an id of
      // someone else's item matches nothing, so it reveals nothing.
      const { rows } = await pool.query<PageRow>(
        `SELECT * FROM (
           SELECT ${ROW_COLUMNS}
             FROM inbox_items i
             JOIN systems y ON y.id = i.system_id
            WHERE ${IN_SCOPE}
              AND i.deleted_at IS NULL
              AND (i.created_at, i.id) > (SELECT p.created_at, p.id FROM inbox_items p
                                           WHERE p.id = $3 AND p.user_id = $1)
            ORDER BY i.created_at DESC, i.id DESC
            LIMIT $4
         ) newest
         ORDER BY created_at, id`,
        [scope.userId, scope.systemId ?? null, afterId, limit],
      );
      return rows.map(toRow);
    },

    async sealedItem(scope, id) {
      const { rows } = await pool.query<{
        notification_id: string;
        user_id: string;
        sealed: Buffer;
        key_id: string;
      }>(
        `SELECT i.notification_id, i.user_id, i.sealed, i.key_id
           FROM inbox_items i
          WHERE i.id = $3 AND ${IN_SCOPE} AND i.deleted_at IS NULL
            AND i.confidential AND i.sealed IS NOT NULL`,
        [scope.userId, scope.systemId ?? null, id],
      );
      const row = rows[0];
      return row === undefined
        ? undefined
        : {
            notificationId: row.notification_id,
            userId: row.user_id,
            sealed: { keyId: row.key_id, data: row.sealed },
          };
    },

    async markOpened(scope, id) {
      const { rows } = await pool.query<{ opened_at: Date; read_at: Date | null }>(
        `UPDATE inbox_items i
            SET opened_at = COALESCE(i.opened_at, now()), read_at = COALESCE(i.read_at, now())
          WHERE i.id = $3 AND ${IN_SCOPE} AND i.deleted_at IS NULL AND i.confidential
         RETURNING i.opened_at, i.read_at`,
        [scope.userId, scope.systemId ?? null, id],
      );
      const row = rows[0];
      return row === undefined ? undefined : { openedAt: row.opened_at, readAt: row.read_at };
    },

    async newestId(scope) {
      const { rows } = await pool.query<{ id: string }>(
        `SELECT i.id FROM inbox_items i
          WHERE ${IN_SCOPE}
          ORDER BY i.created_at DESC, i.id DESC
          LIMIT 1`,
        [scope.userId, scope.systemId ?? null],
      );
      return rows[0]?.id ?? null;
    },
  };
}
