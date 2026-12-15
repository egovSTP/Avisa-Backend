/**
 * Fake channel handlers: they send nothing. For tests, and in development for a provider
 * that is not configured (the inbox, T6.1, is always real). The worker refuses them in production
 * (src/worker.ts): a fake 'sent' is exactly the success Avisa must never report without
 * the provider saying so.
 *
 * By default SMS and e-mail are 'sent' with a fake provider reference, and in-app is
 * 'delivered'. Tests script other outcomes with `decide`.
 */
import { randomUUID } from 'node:crypto';
import type { DeliveryChannel } from '../queue/delivery-queue.js';
import { smsParts, toGsm7 } from './sms/gsm7.js';
import type {
  ChannelHandler,
  ChannelHandlers,
  DeliveryToSend,
  HandlerResult,
  SendOptions,
} from './handler.js';

export const FAKE_PROVIDER_STATUS = 'FAKE';

export function defaultFakeResult(delivery: DeliveryToSend): HandlerResult {
  const base = { providerRef: `fake-${randomUUID()}`, providerStatus: FAKE_PROVIDER_STATUS };
  switch (delivery.channel) {
    case 'sms':
      return { outcome: 'sent', ...base, parts: smsParts(toGsm7(delivery.content.smsText ?? '')) };
    case 'email':
      return { outcome: 'sent', ...base };
    case 'inapp':
      return { outcome: 'delivered', providerStatus: FAKE_PROVIDER_STATUS };
  }
}

export interface FakeHandlerOptions {
  /** Decides each call; default: defaultFakeResult. May wait, throw or watch the signal. */
  decide?: (
    delivery: DeliveryToSend,
    options: SendOptions & { call: 'send' | 'poll' },
  ) => Promise<HandlerResult> | HandlerResult;
}

export function fakeChannelHandler(
  channel: DeliveryChannel,
  options: FakeHandlerOptions = {},
): ChannelHandler {
  const decide = options.decide ?? defaultFakeResult;
  return {
    channel,
    send: async (delivery, sendOptions) => decide(delivery, { ...sendOptions, call: 'send' }),
    poll: async (delivery, sendOptions) => {
      if (options.decide !== undefined) {
        return options.decide(delivery, { ...sendOptions, call: 'poll' });
      }
      // The fake "provider" accepted it: it stands at sent.
      return {
        outcome: 'sent',
        providerStatus: FAKE_PROVIDER_STATUS,
        ...(delivery.providerReference === null ? {} : { providerRef: delivery.providerReference }),
      };
    },
  };
}

export function fakeChannelHandlers(options: FakeHandlerOptions = {}): ChannelHandlers {
  return {
    sms: fakeChannelHandler('sms', options),
    email: fakeChannelHandler('email', options),
    inapp: fakeChannelHandler('inapp', options),
  };
}
