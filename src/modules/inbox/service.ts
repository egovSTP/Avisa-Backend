/**
 * The /me API's logic (T6.3): a person's inbox. The person is always the principal's
 * (never an id from the request); a State portal sees only what its own system sent.
 *
 * Confidential messages (T9.2, ADR 0011) are listed, streamed and returned without their
 * content: a fixed title ("Mensagem confidencial de <sistema>", or "Mensagem expirada" once
 * purged), no body, no link. Only open() gives the content: to the person themself, signed
 * in to Avisa-Frontend (never to a State portal, which reads on the person's behalf), and
 * it records the first opening (opened_at, and read_at).
 */
import type { UserPrincipal } from '../../auth/principal.js';
import { BadRequestError, NotFoundError, ServiceUnavailableError } from '../../http/errors.js';
import type { Logger } from '../../logging/logger.js';
import {
  aad,
  ContentKeyUnavailableError,
  open,
  type ContentKeyring,
} from '../confidential/content-cipher.js';
import { CONFIDENTIAL_EXPIRED_TITLE, confidentialTitle } from '../confidential/notice.js';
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
  /**
   * One item, as listed; a confidential one with its content, for its owner on
   * Avisa-Frontend only, recording the first opening (T9.2). 404 when not in scope.
   */
  open(user: UserPrincipal, id: string): Promise<InboxItemView>;
}

export interface MeInboxOptions {
  /** Opens confidential items (CONTENT_ENCRYPTION_KEY); without it open() answers 503. */
  contentKeyring?: ContentKeyring | null;
  /**
   * The Avisa inbox page (FRONTEND_URL + INBOX_PAGE_PATH): a confidential item's link, so a
   * portal's bell sends the person there to read it (T9.4). Null: no link.
   */
  inboxPageUrl?: string | null;
  logger?: Logger;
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

const isoOrNull = (date: Date | null): string | null => (date === null ? null : date.toISOString());

/**
 * As listed: a confidential item never with its content. Its link is the Avisa inbox page,
 * where its owner reads it (none once expired: there is nothing left to read).
 */
export function viewOf(row: InboxRow, inboxPageUrl: string | null = null): InboxItemView {
  const confidential = row.confidential;
  return {
    id: row.id,
    system: { key: row.systemKey, displayName: row.systemDisplayName },
    title: confidential
      ? row.expired
        ? CONFIDENTIAL_EXPIRED_TITLE
        : confidentialTitle(row.systemDisplayName)
      : row.title,
    body: confidential ? null : row.body,
    link: confidential ? (row.expired ? null : inboxPageUrl) : row.link,
    priority: row.priority,
    createdAt: row.createdAt.toISOString(),
    readAt: isoOrNull(row.readAt),
    confidential,
    expired: row.expired,
    openedAt: isoOrNull(row.openedAt),
  };
}

const CANNOT_OPEN =
  'Não é possível abrir esta mensagem confidencial neste momento. Tente de novo mais tarde.';

export function meInboxService(
  repository: MeInboxRepository,
  options: MeInboxOptions = {},
): MeInboxService {
  const inboxPageUrl = options.inboxPageUrl ?? null;
  const toView = (row: InboxRow): InboxItemView => viewOf(row, inboxPageUrl);
  return {
    async open(user, id) {
      const scope = scopeOf(user);
      const row = await repository.item(scope, id);
      if (row === undefined) throw new NotFoundError(NOT_FOUND);
      // A State portal reads on the person's behalf: confidential content never goes to it.
      if (!row.confidential || row.expired || user.portal !== undefined) return toView(row);
      const sealed = await repository.sealedItem(scope, id);
      // Purged meanwhile: as it is now.
      if (sealed === undefined) {
        const now = await repository.item(scope, id);
        if (now === undefined) throw new NotFoundError(NOT_FOUND);
        return toView(now);
      }
      let content: { title?: unknown; body?: unknown; link?: unknown };
      try {
        content = open(
          options.contentKeyring ?? null,
          aad.inboxItem(sealed.notificationId, sealed.userId),
          sealed.sealed,
        ) as typeof content;
      } catch (error) {
        if (!(error instanceof ContentKeyUnavailableError)) throw error;
        options.logger?.error('confidential inbox item cannot be opened', {
          itemId: id,
          keyId: sealed.sealed.keyId,
          reason: error.message,
          alert: 'content-key',
        });
        throw new ServiceUnavailableError(CANNOT_OPEN);
      }
      const opened = await repository.markOpened(scope, id);
      if (opened === undefined) throw new NotFoundError(NOT_FOUND);
      const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
      return {
        ...toView(row),
        title: text(content.title),
        body: text(content.body),
        link: text(content.link),
        readAt: isoOrNull(opened.readAt),
        openedAt: opened.openedAt.toISOString(),
      };
    },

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
