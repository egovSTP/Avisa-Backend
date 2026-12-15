/**
 * The e-mail channel handler over SMTP (T3.1).
 *
 * Outcomes (CLAUDE.md, rule 3: nothing more optimistic than what the server said):
 *   250 to the message                     -> 'sent', the Message-ID as providerRef
 *   5xx to the recipient or the message    -> 'failed', SMTP_<code>
 *   4xx                                    -> 'retry', SMTP_<code>
 *   connection, timeout, TLS errors        -> 'retry', SMTP_CONNECTION / SMTP_TIMEOUT / SMTP_TLS
 * Two refusals are about Avisa's configuration, not this message, and raise an alert:
 *   - the login (EAUTH, even with a 5xx such as 535): 'retry', since every message would
 *     fail the same way until someone fixes the credentials;
 *   - the sender address (5xx to MAIL FROM): 'failed', as the spec says for a 5xx.
 * No STARTTLS offered, or a certificate not trusted, is SMTP_TLS: retried, alerted, and
 * nothing sent in plain text.
 *
 * A 4xx or 5xx whose text names the host's sending limit ("too many recipients", "rate
 * limit", "sending rate exceeded", "exceeded the max emails per hour") is 'throttled',
 * whatever its class and whatever the command, MAIL FROM included (no alert then): the
 * message is fine, the hour is full.
 *
 * "sent" means the server accepted it. Bounces that come later turn it failed: they go
 * to the Return-Path (SMTP_RETURN_PATH), which the bounce job reads (modules/bounces, T3.3).
 * The Message-ID is the same on every attempt (message.ts), so a resend after a
 * connection dropped mid-message carries the same id.
 */
import type { SmtpConfig } from '../../config/smtp.js';
import type { Logger } from '../../logging/logger.js';
import type { ChannelHandler } from '../handler.js';
import { buildEmail } from './message.js';
import type { SmtpTransports } from './transports.js';

export const EMAIL_ERRORS = {
  nothingToSend: 'EMAIL_NO_CONTENT',
  noCredentials: 'SMTP_NO_CREDENTIALS',
  rateLimited: 'SMTP_RATE_LIMITED',
} as const;

/**
 * What a host says when it refuses mail for its hourly or per-message sending limit, e.g.
 * "452 Too many recipients", "451 Sending rate exceeded", or Exim's (SiteGround's)
 * "550 ... has exceeded the max emails per hour".
 */
const RATE_LIMIT_TEXT =
  /too many (recipients|messages|emails)|rate ?limit|sending (limit|rate)|rate exceeded|exceeded the max|(per|an) hour/i;

export interface SmtpErrorLike {
  code?: string;
  responseCode?: number;
  command?: string;
  response?: string;
  message?: string;
}

export interface MappedSmtpOutcome {
  outcome: 'retry' | 'failed' | 'throttled';
  errorCode: string;
  /** The SMTP reply code, else Nodemailer's error code. */
  providerStatus: string;
  /** Caused by Avisa's configuration (login, sender, TLS): alert. */
  configFault: boolean;
}

const CONNECTION_CODES = new Set(['ECONNECTION', 'ESOCKET', 'EDNS', 'ECONNRESET', 'EPROTOCOL']);

/** The mapping table at the top of the file, for a Nodemailer error. */
export function mapSmtpError(error: SmtpErrorLike): MappedSmtpOutcome {
  const code = error.code ?? 'UNKNOWN';
  const reply = error.responseCode;
  const command = (error.command ?? '').toUpperCase();
  // No STARTTLS (ETLS, e.g. a 502 to STARTTLS), or a certificate we do not trust (a
  // socket error with the certificate's reason). A connection cut during the handshake is
  // a connection problem, not this.
  const tls =
    code === 'ETLS' ||
    command === 'STARTTLS' ||
    /certificate|self[- ]signed|altnames|unable to verify|issuer/i.test(error.message ?? '');

  if (code === 'EAUTH') {
    return {
      outcome: 'retry',
      errorCode: reply === undefined ? 'SMTP_AUTH' : `SMTP_AUTH_${String(reply)}`,
      providerStatus: reply === undefined ? code : String(reply),
      configFault: true,
    };
  }
  if (tls) {
    return {
      outcome: 'retry',
      errorCode: 'SMTP_TLS',
      providerStatus: reply === undefined ? code : String(reply),
      configFault: true,
    };
  }
  if (reply !== undefined && reply >= 400 && reply < 600) {
    const status = String(reply);
    if (RATE_LIMIT_TEXT.test(error.response ?? '')) {
      return {
        outcome: 'throttled',
        errorCode: EMAIL_ERRORS.rateLimited,
        providerStatus: status,
        configFault: false,
      };
    }
    if (reply < 500) {
      return {
        outcome: 'retry',
        errorCode: `SMTP_${status}`,
        providerStatus: status,
        configFault: false,
      };
    }
    return {
      outcome: 'failed',
      errorCode: `SMTP_${status}`,
      providerStatus: status,
      configFault: command.startsWith('MAIL'),
    };
  }
  if (code === 'ETIMEDOUT') {
    return {
      outcome: 'retry',
      errorCode: 'SMTP_TIMEOUT',
      providerStatus: code,
      configFault: false,
    };
  }
  if (CONNECTION_CODES.has(code)) {
    return {
      outcome: 'retry',
      errorCode: 'SMTP_CONNECTION',
      providerStatus: code,
      configFault: false,
    };
  }
  if (code === 'EENVELOPE' || code === 'EMESSAGE') {
    // Refused before any server answer: the same message would be refused again.
    return {
      outcome: 'failed',
      errorCode: `SMTP_${code.slice(1)}`,
      providerStatus: code,
      configFault: false,
    };
  }
  return { outcome: 'retry', errorCode: 'SMTP_ERROR', providerStatus: code, configFault: false };
}

export interface SmtpHandlerDeps {
  config: Pick<SmtpConfig, 'defaultFrom' | 'messageIdDomain' | 'host' | 'returnPath'>;
  transports: SmtpTransports;
  logger: Logger;
}

export function smtpEmailHandler(deps: SmtpHandlerDeps): ChannelHandler {
  const { config, transports, logger } = deps;

  return {
    channel: 'email',

    async send(delivery) {
      const { deliveryId } = delivery;
      const email = buildEmail(delivery, config);
      if (email === null) return { outcome: 'failed', errorCode: EMAIL_ERRORS.nothingToSend };

      const transport = transports.get(email.credentialRef);
      if (transport === null) {
        logger.error('no SMTP credentials for the e-mail sender', {
          alert: 'smtp-config',
          deliveryId,
          credentialRef: email.credentialRef,
          sender: email.from.address,
        });
        return { outcome: 'retry', errorCode: EMAIL_ERRORS.noCredentials };
      }

      try {
        const info = await transport.sendMail({
          from: email.from,
          to: email.to,
          ...(email.replyTo === undefined ? {} : { replyTo: email.replyTo }),
          subject: email.subject,
          html: email.html,
          text: email.text,
          messageId: email.messageId,
          headers: email.headers,
          envelope: { from: email.envelopeFrom, to: [email.to] },
        });
        const status = /^\d{3}/.exec(info.response)?.[0] ?? '250';
        return { outcome: 'sent', providerRef: email.messageId, providerStatus: status };
      } catch (error) {
        const smtpError = error as SmtpErrorLike;
        const mapped = mapSmtpError(smtpError);
        const details = {
          deliveryId,
          credentialRef: email.credentialRef,
          sender: email.from.address,
          errorCode: mapped.errorCode,
          providerStatus: mapped.providerStatus,
          smtpCommand: smtpError.command ?? null,
          // The server's words: may name the recipient, which the logger masks.
          smtpResponse: smtpError.response ?? smtpError.message ?? null,
        };
        if (mapped.configFault) {
          logger.error(
            'the SMTP server refused our configuration: e-mail fails until it is fixed',
            {
              alert: 'smtp-config',
              ...details,
            },
          );
        } else if (mapped.outcome === 'failed') {
          logger.warn('the SMTP server refused the e-mail', details);
        } else if (mapped.outcome === 'throttled') {
          logger.warn('the SMTP server refused for its sending limit', details);
        } else {
          logger.info('SMTP attempt to be retried', details);
        }
        return {
          outcome: mapped.outcome,
          errorCode: mapped.errorCode,
          providerStatus: mapped.providerStatus,
        };
      }
    },
    // No poll(): SMTP has no status query. Bounces come back by mail (modules/bounces).
  };
}
