/**
 * The SMS channel handler on the Unitel A2P API (T2.1).
 *
 * Every Unitel answer maps to an outcome (table: docs/providers/unitel/status-mapping.md,
 * implemented by mapUnitelResult): accepted -> 'sent' with the SerialNo as providerRef;
 * permanent refusals -> 'failed' with the Unitel code; throttling, 5xx and connection
 * problems -> 'retry'. Nothing more optimistic than what Unitel said (CLAUDE.md, rule 3).
 *
 * Avisa picks the SerialNo (from the delivery's provider_serial), and it is the same on
 * every attempt (rule 4). Unitel echoes it; it is the reference a delivery report would
 * carry, if Unitel ever sends one.
 *
 * Ambiguous answers (a timeout or a dropped connection after the whole request was sent,
 * a 504, an unreadable 200): Unitel may have sent the SMS. It has no status query, so
 * this handler has no poll(). Instead:
 *   - the first ambiguous attempt is 'retry' with ambiguous: true: the worker counts it
 *     (ambiguous_attempts) and runs the job again, which sends once more with the same
 *     SerialNo. The risk of a duplicate SMS is logged.
 *   - after that, any 'retry' carries the SerialNo as providerRef, so the worker sends no
 *     more: the delivery stays queued with AWAITING_DELIVERY_REPORT (T1.4, T2.3).
 * So a message is resent at most once after an ambiguous attempt.
 *
 * Text: the stored text is already GSM-7 (toGsm7() runs when the notification is accepted,
 * for templates and ready text alike). It goes through toGsm7() once more here, which
 * changes nothing in GSM-7 text, so that what reaches Unitel is GSM-7 whatever wrote the
 * row; 'sent' carries the parts of exactly that text, which replace the count stored on
 * acceptance and are what usage counts.
 */
import type { UnitelConfig } from '../../config/unitel.js';
import { serialNo } from '../../config/unitel.js';
import type { Logger } from '../../logging/logger.js';
import type { ChannelHandler, HandlerResult } from '../handler.js';
import { smsParts, toGsm7 } from './gsm7.js';
import { UNITEL_ACCEPTED, type UnitelCallResult, type UnitelClient } from './unitel-client.js';

/**
 * ResponseCodes that mean Unitel took the message: 'sent', never 'delivered' (it gives no
 * proof of delivery either way). 70001 is not in Unitel's documentation: it was seen on a
 * real send to a phone that did not receive the SMS at the time (status-mapping.md).
 */
export const UNITEL_ACCEPTED_CODES: Readonly<Record<number, string>> = {
  [UNITEL_ACCEPTED]: 'Operation successfull',
  70001: 'Queued for later delivery',
};

/** Documented ResponseCodes that refuse the message for good (a2p-api.md, "Erros"). */
export const UNITEL_PERMANENT_CODES: Readonly<Record<number, string>> = {
  [-2]: 'Provided token does not match existing clientID',
  [-100]: 'Issuing IP rejected',
};

/** Error codes the handler sets without asking Unitel. */
export const SMS_ERRORS = {
  noRecipient: 'SMS_NO_RECIPIENT',
  invalidNumber: 'SMS_INVALID_NUMBER',
  noContent: 'CONTENT_PURGED',
  noAccount: 'UNITEL_NO_ACCOUNT',
} as const;

export interface MappedOutcome {
  outcome: 'sent' | 'retry' | 'failed';
  errorCode?: string;
  /** What Unitel said: its ResponseCode, else HTTP <status>, else the transport problem. */
  providerStatus: string;
  /** Unitel may have taken the message although we have no answer saying so. */
  ambiguous: boolean;
  /**
   * Caused by Avisa's own configuration (credentials, IP allowlist, URL): every message
   * fails the same way until someone fixes it, so it is logged as an alert.
   */
  configFault: boolean;
}

function mapped(
  outcome: MappedOutcome['outcome'],
  providerStatus: string,
  extra: Partial<Pick<MappedOutcome, 'errorCode' | 'ambiguous' | 'configFault'>> = {},
): MappedOutcome {
  return {
    outcome,
    providerStatus,
    ambiguous: extra.ambiguous ?? false,
    configFault: extra.configFault ?? false,
    ...(extra.errorCode === undefined ? {} : { errorCode: extra.errorCode }),
  };
}

/** The mapping table of docs/providers/unitel/status-mapping.md. */
export function mapUnitelResult(result: UnitelCallResult): MappedOutcome {
  if (result.kind === 'no-answer') {
    const status = result.code === undefined ? result.reason : `${result.reason} ${result.code}`;
    if (result.sent) {
      const errorCode = {
        'connect-timeout': 'UNITEL_TIMEOUT', // cannot happen once sent; kept total
        timeout: 'UNITEL_TIMEOUT',
        connection: 'UNITEL_CONNECTION_LOST',
        aborted: 'UNITEL_ABORTED',
      }[result.reason];
      return mapped('retry', status, { errorCode, ambiguous: true });
    }
    const errorCode = {
      'connect-timeout': 'UNITEL_CONNECT_TIMEOUT',
      timeout: 'UNITEL_CONNECT_TIMEOUT',
      connection: 'UNITEL_UNREACHABLE',
      aborted: 'UNITEL_ABORTED',
    }[result.reason];
    return mapped('retry', status, { errorCode });
  }

  const { httpStatus, reply } = result;
  const http = `HTTP ${String(httpStatus)}`;

  // A documented refusal is final whatever the HTTP status it came with.
  if (reply !== null && reply.responseCode in UNITEL_PERMANENT_CODES) {
    return mapped('failed', String(reply.responseCode), {
      errorCode: `UNITEL_${String(reply.responseCode)}`,
      configFault: true,
    });
  }

  if (httpStatus >= 200 && httpStatus < 300) {
    if (reply === null) {
      // It answered "OK" in a shape we cannot read: it may well have sent the SMS.
      return mapped('retry', http, { errorCode: 'UNITEL_UNREADABLE_ANSWER', ambiguous: true });
    }
    if (reply.responseCode in UNITEL_ACCEPTED_CODES) {
      return mapped('sent', String(reply.responseCode));
    }
    // Undocumented ResponseCode: failed, never retried, so that an unknown refusal is
    // never sent twice. Each new code goes into the mapping table once Unitel explains it.
    return mapped('failed', String(reply.responseCode), {
      errorCode: `UNITEL_${String(reply.responseCode)}`,
    });
  }

  const errorCode = `UNITEL_HTTP_${String(httpStatus)}`;
  switch (httpStatus) {
    case 400: // our request is malformed: the same request will be refused again
    case 401:
    case 403:
      return mapped('failed', http, { errorCode, configFault: true });
    case 404: // wrong base URL, or the gateway is being redeployed
      return mapped('retry', http, { errorCode, configFault: true });
    case 408: // the server did not receive the whole request
    case 429: // throttled
      return mapped('retry', http, { errorCode });
    case 504: // the gateway gave up waiting for the backend, which may have sent it
      return mapped('retry', http, { errorCode, ambiguous: true });
  }
  if (httpStatus >= 500) return mapped('retry', http, { errorCode });
  if (httpStatus >= 400) return mapped('failed', http, { errorCode });
  // 1xx/3xx: not an answer to a POST we know how to read (a redirect is not followed).
  return mapped('retry', http, { errorCode, configFault: true });
}

export interface UnitelHandlerDeps {
  config: UnitelConfig;
  client: UnitelClient;
  logger: Logger;
}

export function unitelSmsHandler(deps: UnitelHandlerDeps): ChannelHandler {
  const { config, client, logger } = deps;

  return {
    channel: 'sms',

    async send(delivery, { signal }) {
      const { deliveryId } = delivery;
      const phone = delivery.recipient.phone;
      const stored = delivery.content.smsText;
      if (phone === null) return { outcome: 'failed', errorCode: SMS_ERRORS.noRecipient };
      if (stored === null) return { outcome: 'failed', errorCode: SMS_ERRORS.noContent };
      const text = toGsm7(stored);
      // Stored as E.164 (+2399912345); Unitel wants the digits with the country code.
      const msisdn = phone.replace(/^\+/, '');
      if (!/^\d{8,15}$/.test(msisdn)) {
        return { outcome: 'failed', errorCode: SMS_ERRORS.invalidNumber };
      }
      const account = config.accounts.get(delivery.smsSenderName ?? '');
      if (account === undefined) {
        logger.error('no Unitel account for the SMS sender: configure UNITEL_SENDERS', {
          alert: 'unitel-config',
          deliveryId,
          smsSender: delivery.smsSenderName,
        });
        return { outcome: 'failed', errorCode: SMS_ERRORS.noAccount };
      }

      const serial = serialNo(config, delivery.providerSerial);
      const result = await client.sendSms(
        { clientId: account.clientId, token: account.token, serialNo: serial, msisdn, text },
        { signal },
      );
      const outcome = mapUnitelResult(result);
      const details = {
        deliveryId,
        smsSender: account.senderId,
        // A number: the log redaction masks digit strings that look like phone numbers.
        serialNo: Number(serial),
        errorCode: outcome.errorCode,
        providerStatus: outcome.providerStatus,
        ...(result.kind === 'answer'
          ? { httpStatus: result.httpStatus, responseDesc: result.reply?.responseDesc ?? null }
          : { requestSent: result.sent }),
      };

      if (outcome.configFault) {
        logger.error("Unitel refused Avisa's configuration: every SMS fails until it is fixed", {
          alert: 'unitel-config',
          ...details,
        });
      } else if (outcome.outcome === 'failed') {
        logger.warn('Unitel refused the SMS', details);
      }

      if (outcome.outcome === 'sent') {
        if (
          result.kind === 'answer' &&
          result.reply?.serialNo != null &&
          result.reply.serialNo !== serial
        ) {
          logger.warn('Unitel echoed a different SerialNo; keeping ours', {
            deliveryId,
            serialNo: Number(serial),
            echoed: Number(result.reply.serialNo),
          });
        }
        return {
          outcome: 'sent',
          providerRef: serial,
          providerStatus: outcome.providerStatus,
          parts: smsParts(text),
        };
      }

      const base: HandlerResult = {
        outcome: outcome.outcome,
        providerStatus: outcome.providerStatus,
        ...(outcome.errorCode === undefined ? {} : { errorCode: outcome.errorCode }),
      };
      if (outcome.outcome === 'failed') return base;

      if (delivery.ambiguousAttempts > 0) {
        // This was the one resend after an ambiguous attempt: send no more. The reference
        // makes the worker wait for a delivery report instead.
        logger.warn('SMS may have been sent already; no further attempts', {
          ...details,
          ambiguousAttempts: delivery.ambiguousAttempts,
        });
        return { ...base, providerRef: serial, ambiguous: outcome.ambiguous };
      }
      if (outcome.ambiguous) {
        logger.warn('Unitel may have taken the SMS without answering; resending once', details);
        return { ...base, ambiguous: true };
      }
      logger.info('Unitel attempt to be retried', details);
      return base;
    },

    // No poll(): Unitel has no status query (docs/providers/unitel/review.md, gap 1).
  };
}
