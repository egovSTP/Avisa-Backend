import { describe, expect, it, jest } from '@jest/globals';
import type pg from 'pg';
import type { Logger } from '../../logging/logger.js';
import {
  inboxEventBus,
  type InboxItemCreated,
  type InboxNotice,
} from '../../modules/inbox/events.js';
import type { GroupResolution, GroupResolver } from '../../modules/groups/resolver.js';
import type {
  InboxRepository,
  NewInboxItem,
  NewInboxItems,
} from '../../modules/inbox/repository.js';
import type { DeliveryToSend } from '../handler.js';
import { INBOX_ERRORS, INBOX_PROVIDER_STATUS, inboxHandler } from './inbox-handler.js';

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() } as unknown as Logger;
const db = {} as unknown as pg.PoolClient;
const signal = new AbortController().signal;

function delivery(overrides: Partial<DeliveryToSend> = {}): DeliveryToSend {
  return {
    deliveryId: 'd-1',
    notificationId: 'n-1',
    channel: 'inapp',
    systemId: 's-1',
    systemDisplayName: 'GovPay',
    systemEmailReplyTo: null,
    systemEmailLogoUrl: null,
    attempts: 0,
    providerReference: null,
    providerSerial: '1',
    ambiguousAttempts: 0,
    highPriority: false,
    confidential: false,
    recipient: { phone: null, email: null, userId: 'user-1' },
    smsSenderId: null,
    smsSenderName: null,
    emailSenderId: null,
    emailSender: null,
    content: {
      smsText: null,
      emailSubject: null,
      emailText: null,
      emailHtml: null,
      inappTitle: 'Pagamento recebido',
      inappBody: 'Recebemos 1 500,00 STN.',
      inappLink: 'https://govpay.gov.st/ordens/GP-1',
    },
    ...overrides,
  };
}

/** A pool whose connections record the statements of each chunk's transaction. */
function fakePool() {
  const statements: string[] = [];
  const pool = {
    connect: () =>
      Promise.resolve({
        query: (sql: string) => {
          statements.push(sql);
          return Promise.resolve({ rows: [] });
        },
        release: () => undefined,
      }),
  } as unknown as pg.Pool;
  return { pool, statements };
}

function setup(
  options: {
    resolve?: () => Promise<GroupResolution>;
    groups?: boolean;
    /** Called as each chunk is written. */
    onChunk?: () => void;
  } = {},
) {
  const stored: { client: pg.PoolClient; item: NewInboxItem }[] = [];
  const chunks: NewInboxItems[] = [];
  const counts: { deliveryId: string; count: number }[] = [];
  const announced: { client: pg.PoolClient; notices: InboxNotice[] }[] = [];
  const holders = new Set<string>();
  const repository: InboxRepository = {
    insert: (client, item) => {
      stored.push({ client, item });
      return Promise.resolve({ id: 'item-1', created: true });
    },
    insertMany: (_client, items) => {
      chunks.push(items);
      options.onChunk?.();
      const created = items.userIds.filter((id) => !holders.has(id));
      for (const id of created) holders.add(id);
      return Promise.resolve(created.map((userId) => ({ id: `item-${userId}`, userId })));
    },
    countForNotification: () => Promise.resolve(holders.size),
    recordRecipientCount: (_client, deliveryId, count) => {
      counts.push({ deliveryId, count });
      return Promise.resolve();
    },
    announce: (client, notices) => {
      announced.push({ client, notices: [...notices] });
      return Promise.resolve();
    },
  };
  const events = inboxEventBus(logger);
  const published: InboxItemCreated[] = [];
  events.subscribe((event) => {
    published.push(event);
  });
  const { pool, statements } = fakePool();
  const resolver: GroupResolver = {
    resolve: options.resolve ?? (() => Promise.resolve({ kind: 'members', userIds: [] })),
  };
  const handler = inboxHandler({
    repository,
    events,
    linkDomains: ['gov.st'],
    ...(options.groups === false ? {} : { groups: { resolver, pool, chunkSize: 2, logger } }),
  });
  return { handler, stored, published, chunks, counts, holders, statements, announced };
}

const toGroup = (): Partial<DeliveryToSend> => ({
  recipient: {
    phone: null,
    email: null,
    userId: null,
    group: { clientId: 'govpay', role: 'gestor', institutionId: 'dgrn' },
  },
});

describe('inboxHandler', () => {
  it('stores the item with the delivery transaction and answers delivered', async () => {
    const { handler, stored, published, announced } = setup();

    const result = await handler.send(delivery({ highPriority: true }), { signal, db });

    expect(result).toMatchObject({ outcome: 'delivered', providerStatus: INBOX_PROVIDER_STATUS });
    expect(stored).toEqual([
      {
        client: db,
        item: {
          userId: 'user-1',
          notificationId: 'n-1',
          systemId: 's-1',
          title: 'Pagamento recebido',
          body: 'Recebemos 1 500,00 STN.',
          link: 'https://govpay.gov.st/ordens/GP-1',
          priority: 'high',
        },
      },
    ]);
    // The NOTIFY (T6.4) is sent in the delivery's transaction: PostgreSQL holds it until
    // the commit. Nothing is published in process before the processor's commit.
    expect(announced).toEqual([{ client: db, notices: [{ userId: 'user-1', itemId: 'item-1' }] }]);
    expect(published).toEqual([]);
    result.afterCommit?.();
    expect(published).toEqual([{ type: 'inbox.created', userId: 'user-1', itemId: 'item-1' }]);
  });

  it('records one recipient for a person', async () => {
    const { handler, counts } = setup();

    await handler.send(delivery(), { signal, db });

    expect(counts).toEqual([{ deliveryId: 'd-1', count: 1 }]);
  });

  it('fails a link that is not on the allowed domains, storing nothing', async () => {
    const { handler, stored } = setup();
    const d = delivery();
    d.content.inappLink = 'https://example.org/phishing';

    expect(await handler.send(d, { signal, db })).toEqual({
      outcome: 'failed',
      errorCode: INBOX_ERRORS.linkNotAllowed,
    });
    expect(stored).toEqual([]);
  });

  it('fails a delivery with no user id', async () => {
    const { handler, stored } = setup();
    const d = delivery({ recipient: { phone: null, email: null, userId: null } });

    expect(await handler.send(d, { signal, db })).toEqual({
      outcome: 'failed',
      errorCode: INBOX_ERRORS.noRecipient,
    });
    expect(stored).toEqual([]);
  });

  it('refuses to run outside the delivery transaction', async () => {
    const { handler } = setup();

    await expect(handler.send(delivery(), { signal })).rejects.toThrow(/delivery transaction/);
  });

  describe('a group (T6.2)', () => {
    const members =
      (...userIds: string[]) =>
      () =>
        Promise.resolve<GroupResolution>({ kind: 'members', userIds });

    it('writes one item per member in chunks that each commit, then delivers', async () => {
      const { handler, chunks, published, counts, statements, stored, announced } = setup({
        resolve: members('u-1', 'u-2', 'u-3', 'u-4', 'u-5'),
      });

      const result = await handler.send(delivery({ ...toGroup(), highPriority: true }), {
        signal,
        db,
      });

      expect(result).toEqual({ outcome: 'delivered', providerStatus: INBOX_PROVIDER_STATUS });
      expect(chunks.map((c) => c.userIds)).toEqual([['u-1', 'u-2'], ['u-3', 'u-4'], ['u-5']]);
      expect(chunks[0]).toMatchObject({
        notificationId: 'n-1',
        systemId: 's-1',
        title: 'Pagamento recebido',
        body: 'Recebemos 1 500,00 STN.',
        link: 'https://govpay.gov.st/ordens/GP-1',
        priority: 'high',
      });
      expect(statements).toEqual(['BEGIN', 'COMMIT', 'BEGIN', 'COMMIT', 'BEGIN', 'COMMIT']);
      // Each chunk is announced once committed.
      expect(published.map((e) => e.userId)).toEqual(['u-1', 'u-2', 'u-3', 'u-4', 'u-5']);
      expect(counts).toEqual([{ deliveryId: 'd-1', count: 5 }]);
      expect(stored).toEqual([]);
      // One NOTIFY per item, in its chunk's transaction (not the delivery's).
      expect(announced.map((a) => a.notices.map((n) => n.userId))).toEqual([
        ['u-1', 'u-2'],
        ['u-3', 'u-4'],
        ['u-5'],
      ]);
      expect(announced.every((a) => a.client !== db)).toBe(true);
    });

    it('resumes: the people who already have their item are skipped', async () => {
      const { handler, holders, published, counts } = setup({
        resolve: members('u-1', 'u-2', 'u-3'),
      });
      holders.add('u-1');
      holders.add('u-2');

      await handler.send(delivery(toGroup()), { signal, db });

      expect(published.map((e) => e.userId)).toEqual(['u-3']);
      expect(counts).toEqual([{ deliveryId: 'd-1', count: 3 }]);
    });

    it('stops between chunks when aborted, keeping what is committed', async () => {
      const controller = new AbortController();
      const { handler, chunks, holders, statements, counts } = setup({
        resolve: members('u-1', 'u-2', 'u-3', 'u-4'),
        // The job expires while the first chunk is being written.
        onChunk: () => {
          controller.abort();
        },
      });

      await expect(
        handler.send(delivery(toGroup()), { signal: controller.signal, db }),
      ).rejects.toThrow();
      expect(chunks).toHaveLength(1);
      expect(statements).toEqual(['BEGIN', 'COMMIT']);
      expect([...holders]).toEqual(['u-1', 'u-2']);
      expect(counts).toEqual([]);
    });

    it('fails an empty group with GROUP_EMPTY, never as delivered', async () => {
      const { handler, counts, chunks } = setup({ resolve: members() });

      expect(await handler.send(delivery(toGroup()), { signal, db })).toEqual({
        outcome: 'failed',
        errorCode: INBOX_ERRORS.groupEmpty,
      });
      expect(chunks).toEqual([]);
      expect(counts).toEqual([{ deliveryId: 'd-1', count: 0 }]);
    });

    it('fails an unknown role or client', async () => {
      const role = setup({ resolve: () => Promise.resolve({ kind: 'role-not-found' }) });
      expect(await role.handler.send(delivery(toGroup()), { signal, db })).toEqual({
        outcome: 'failed',
        errorCode: 'GROUP_ROLE_NOT_FOUND',
      });
      const client = setup({ resolve: () => Promise.resolve({ kind: 'client-not-found' }) });
      expect(await client.handler.send(delivery(toGroup()), { signal, db })).toEqual({
        outcome: 'failed',
        errorCode: 'GROUP_CLIENT_NOT_FOUND',
      });
    });

    it('retries when Keycloak cannot be read', async () => {
      const { handler, chunks } = setup({
        resolve: () => Promise.reject(new Error('Keycloak Admin API: client lookup timed out')),
      });

      expect(await handler.send(delivery(toGroup()), { signal, db })).toEqual({
        outcome: 'retry',
        errorCode: INBOX_ERRORS.groupResolverUnavailable,
      });
      expect(chunks).toEqual([]);
    });

    it('fails when this worker cannot resolve groups', async () => {
      const { handler } = setup({ groups: false });

      expect(await handler.send(delivery(toGroup()), { signal, db })).toEqual({
        outcome: 'failed',
        errorCode: INBOX_ERRORS.groupsNotConfigured,
      });
    });
  });
});
