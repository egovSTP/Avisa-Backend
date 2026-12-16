/**
 * The /me API's logic (T6.3): a person's inbox. The person is always the principal's
 * (never an id from the request); a State portal sees only what its own system sent.
 */
import type { UserPrincipal } from '../../auth/principal.js';
import { BadRequestError, NotFoundError } from '../../http/errors.js';
import type { InboxCursor, InboxRow, InboxScope, MeInboxRepository } from './me-repository.js';
import type { InboxItemView, InboxListQuery } from './schemas.js';

export interface InboxPage {
  items: InboxItemView[];
  nextCursor: string | null;
}

export interface UnreadCount {
  count: number;
  bySystem: Record<string, number>;
}

export interface MeInboxService {
  list(user: UserPrincipal, query: InboxListQuery): Promise<InboxPage>;
  unreadCount(user: UserPrincipal): Promise<UnreadCount>;
  markRead(user: UserPrincipal, id: string): Promise<void>;
  markAllRead(user: UserPrincipal, system: string | undefined): Promise<number>;
  remove(user: UserPrincipal, id: string): Promise<void>;
  /** The item, when it is the person's (and the portal's) and not removed (T6.4). */
  item(user: UserPrincipal, id: string): Promise<InboxItemView | undefined>;
  /** At most `limit` items after `afterId`, the newest ones, oldest first (T6.4). */
  after(user: UserPrincipal, afterId: string, limit: number): Promise<InboxItemView[]>;
  /** The newest item's id, or null: where a stream starts when it has nothing to resume. */
  newestId(user: UserPrincipal): Promise<string | null>;
}

const NOT_FOUND = 'A notificação não existe na sua caixa.';
const BAD_CURSOR = 'O cursor não é válido: use o nextCursor da página anterior.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function scopeOf(user: UserPrincipal): InboxScope {
  return user.portal === undefined
    ? { userId: user.userId }
    : { userId: user.userId, systemId: user.portal.systemId };
}

export function encodeCursor(row: Pick<InboxRow, 'createdAtMicros' | 'id'>): string {
  return Buffer.from(`${row.createdAtMicros.toString()}|${row.id}`).toString('base64url');
}

export function decodeCursor(cursor: string): InboxCursor {
  const [micros, id, extra] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (
    extra !== undefined ||
    micros === undefined ||
    !/^\d{1,18}$/.test(micros) ||
    id === undefined ||
    !UUID.test(id)
  ) {
    throw new BadRequestError(BAD_CURSOR);
  }
  return { createdAtMicros: BigInt(micros), id };
}

export function toView(row: InboxRow): InboxItemView {
  return {
    id: row.id,
    system: { key: row.systemKey, displayName: row.systemDisplayName },
    title: row.title,
    body: row.body,
    link: row.link,
    priority: row.priority,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt === null ? null : row.readAt.toISOString(),
  };
}

export function meInboxService(repository: MeInboxRepository): MeInboxService {
  return {
    async list(user, query) {
      const rows = await repository.page(scopeOf(user), {
        ...(query.system === undefined ? {} : { system: query.system }),
        unreadOnly: query.unread === true,
        after: query.cursor === undefined ? null : decodeCursor(query.cursor),
        limit: query.limit,
      });
      const page = rows.slice(0, query.limit);
      const last = page.at(-1);
      return {
        items: page.map(toView),
        nextCursor: rows.length > query.limit && last !== undefined ? encodeCursor(last) : null,
      };
    },

    async unreadCount(user) {
      const bySystem = await repository.unreadBySystem(scopeOf(user));
      let count = 0;
      for (const n of bySystem.values()) count += n;
      return { count, bySystem: Object.fromEntries(bySystem) };
    },

    async markRead(user, id) {
      if (!(await repository.markRead(scopeOf(user), id))) throw new NotFoundError(NOT_FOUND);
    },

    markAllRead(user, system) {
      return repository.markAllRead(scopeOf(user), system);
    },

    async remove(user, id) {
      if (!(await repository.remove(scopeOf(user), id))) throw new NotFoundError(NOT_FOUND);
    },

    async item(user, id) {
      const row = await repository.item(scopeOf(user), id);
      return row === undefined ? undefined : toView(row);
    },

    async after(user, afterId, limit) {
      return (await repository.after(scopeOf(user), afterId, limit)).map(toView);
    },

    newestId(user) {
      return repository.newestId(scopeOf(user));
    },
  };
}
