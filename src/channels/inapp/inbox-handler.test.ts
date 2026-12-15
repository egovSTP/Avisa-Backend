import { describe, expect, it, jest } from '@jest/globals';
import type pg from 'pg';
import type { Logger } from '../../logging/logger.js';
import { inboxEventBus, type InboxItemCreated } from '../../modules/inbox/events.js';
import type { InboxRepository, NewInboxItem } from '../../modules/inbox/repository.js';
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

function setup() {
  const stored: { client: pg.PoolClient; item: NewInboxItem }[] = [];
  const repository: InboxRepository = {
    insert: (client, item) => {
      stored.push({ client, item });
      return Promise.resolve({ id: 'item-1', created: true });
    },
  };
  const events = inboxEventBus(logger);
  const published: InboxItemCreated[] = [];
  events.subscribe((event) => {
    published.push(event);
  });
  const handler = inboxHandler({ repository, events, linkDomains: ['gov.st'] });
  return { handler, stored, published };
}

describe('inboxHandler', () => {
  it('stores the item with the delivery transaction and answers delivered', async () => {
    const { handler, stored, published } = setup();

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
    // Nothing is published before the processor's commit.
    expect(published).toEqual([]);
    result.afterCommit?.();
    expect(published).toEqual([{ type: 'inbox.created', userId: 'user-1', itemId: 'item-1' }]);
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
});
