import { jest } from '@jest/globals';
import type { Logger } from '../../logging/logger.js';
import type { DeliveryToSend } from '../handler.js';
import { mapSmtpError, smtpEmailHandler, type SmtpErrorLike } from './smtp-handler.js';
import type { SmtpTransports } from './transports.js';

describe('mapSmtpError', () => {
  it.each([
    // A 5xx to the recipient or the message: failed with the code.
    [{ code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO' }, 'failed', 'SMTP_550', false],
    [{ code: 'EMESSAGE', responseCode: 554, command: 'DATA' }, 'failed', 'SMTP_554', false],
    // A 5xx to MAIL FROM: the sender is not allowed. Failed, and an alert.
    [{ code: 'EENVELOPE', responseCode: 553, command: 'MAIL FROM' }, 'failed', 'SMTP_553', true],
    // 4xx: retried.
    [{ code: 'EENVELOPE', responseCode: 451, command: 'RCPT TO' }, 'retry', 'SMTP_451', false],
    [{ code: 'EMESSAGE', responseCode: 421, command: 'DATA' }, 'retry', 'SMTP_421', false],
    // The login: retried and alerted, even with a 5xx.
    [{ code: 'EAUTH', responseCode: 535, command: 'AUTH PLAIN' }, 'retry', 'SMTP_AUTH_535', true],
    [{ code: 'EAUTH' }, 'retry', 'SMTP_AUTH', true],
    // Connection, timeout and TLS problems: retried.
    [
      { code: 'ECONNECTION', message: 'Connection closed unexpectedly' },
      'retry',
      'SMTP_CONNECTION',
      false,
    ],
    [{ code: 'ESOCKET', message: 'read ECONNRESET' }, 'retry', 'SMTP_CONNECTION', false],
    [{ code: 'ETIMEDOUT', message: 'Greeting never received' }, 'retry', 'SMTP_TIMEOUT', false],
    [{ code: 'ETLS', message: 'Error initiating TLS' }, 'retry', 'SMTP_TLS', true],
    [{ code: 'ESOCKET', message: 'self-signed certificate' }, 'retry', 'SMTP_TLS', true],
    // No STARTTLS: the server's 502 to STARTTLS is about TLS, not the message.
    [
      { code: 'ETLS', responseCode: 502, command: 'STARTTLS', message: 'Error upgrading' },
      'retry',
      'SMTP_TLS',
      true,
    ],
    // A cut during the TLS handshake is a connection problem.
    [
      {
        code: 'ESOCKET',
        message: 'socket disconnected before secure TLS connection was established',
      },
      'retry',
      'SMTP_CONNECTION',
      false,
    ],
    // Anything else: retried, never reported as sent.
    [{ message: 'boom' }, 'retry', 'SMTP_ERROR', false],
  ] as const)('%j -> %s %s', (error, outcome, errorCode, configFault) => {
    expect(mapSmtpError(error)).toMatchObject({ outcome, errorCode, configFault });
  });

  describe('the host refusing mail for its sending limit', () => {
    it.each([452, 550])('a %i reply that names the limit is throttled', (responseCode) => {
      expect(
        mapSmtpError({
          code: 'EENVELOPE',
          responseCode,
          command: 'RCPT TO',
          response: `${String(responseCode)} 4.5.3 Too many recipients`,
        }),
      ).toEqual({
        outcome: 'throttled',
        errorCode: 'SMTP_RATE_LIMITED',
        providerStatus: String(responseCode),
        configFault: false,
      });
    });

    it('a 550 that is about the recipient is still failed', () => {
      expect(
        mapSmtpError({
          code: 'EENVELOPE',
          responseCode: 550,
          command: 'RCPT TO',
          response: '550 no such user',
        }),
      ).toMatchObject({ outcome: 'failed', errorCode: 'SMTP_550' });
    });

    it('a login refusal that mentions the limit is still a login problem', () => {
      expect(
        mapSmtpError({
          code: 'EAUTH',
          responseCode: 535,
          command: 'AUTH PLAIN',
          response: '535 rate limit exceeded',
        }),
      ).toMatchObject({ outcome: 'retry', errorCode: 'SMTP_AUTH_535', configFault: true });
    });

    // One case per phrase family hosts use; SiteGround runs Exim.
    it.each([
      [452, 'RCPT TO', '452 4.5.3 Too many recipients'],
      [451, 'DATA', '451 4.7.1 too many messages, slow down'],
      [550, 'RCPT TO', '550 5.7.1 ratelimit exceeded for this sender'],
      [421, 'MAIL FROM', '421 4.7.0 rate limit reached'],
      [550, 'DATA', '550 5.4.6 daily sending limit reached'],
      [451, 'RCPT TO', '451 4.7.1 Sending rate exceeded'],
      [550, 'RCPT TO', '550 Domain avisa.gov.st has exceeded the max emails per hour (100/100)'],
      [550, 'MAIL FROM', '550 5.7.1 you may send 100 messages per hour'],
    ] as const)('%i to %s "%s" is throttled', (responseCode, command, response) => {
      expect(mapSmtpError({ code: 'EENVELOPE', responseCode, command, response })).toEqual({
        outcome: 'throttled',
        errorCode: 'SMTP_RATE_LIMITED',
        providerStatus: String(responseCode),
        configFault: false,
      });
    });

    it.each([
      [550, 'RCPT TO', '550 5.1.1 no such user', 'failed', 'SMTP_550', false],
      [421, 'DATA', '421 try again later', 'retry', 'SMTP_421', false],
      [553, 'MAIL FROM', '553 5.7.1 sender not allowed', 'failed', 'SMTP_553', true],
    ] as const)(
      '%i to %s "%s" is not a rate refusal',
      (responseCode, command, response, outcome, errorCode, configFault) => {
        expect(mapSmtpError({ code: 'EENVELOPE', responseCode, command, response })).toMatchObject({
          outcome,
          errorCode,
          configFault,
        });
      },
    );
  });
});

describe('smtpEmailHandler logging', () => {
  function fakeLogger() {
    return { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  }

  function handlerRefusedWith(error: SmtpErrorLike) {
    const logger = fakeLogger();
    const transport = {
      sendMail: jest.fn(() => Promise.reject(Object.assign(new Error('x'), error))),
    };
    const transports = {
      get: () => transport,
      verify: () => Promise.resolve(),
      refs: () => ['SMTP'],
      close: () => undefined,
    } as unknown as SmtpTransports;
    const handler = smtpEmailHandler({
      config: {
        defaultFrom: 'noreply@avisa.gov.st',
        messageIdDomain: 'avisa.gov.st',
        host: 'h',
        returnPath: null,
      },
      transports,
      logger: logger as unknown as Logger,
    });
    return { handler, logger };
  }

  const delivery = {
    deliveryId: '0193a7c0-0000-7000-8000-000000000001',
    notificationId: '0193a7c0-0000-7000-8000-0000000000aa',
    channel: 'email',
    systemId: 's',
    systemDisplayName: 'GovPay',
    systemEmailReplyTo: null,
    systemEmailLogoUrl: null,
    attempts: 0,
    providerReference: null,
    providerSerial: '1',
    ambiguousAttempts: 0,
    highPriority: false,
    confidential: false,
    recipient: { phone: null, email: 'joana@example.org', userId: null },
    smsSenderId: null,
    smsSenderName: null,
    emailSenderId: null,
    emailSender: null,
    content: {
      smsText: null,
      emailSubject: 'Assunto',
      emailText: 'Corpo',
      emailHtml: null,
      inappTitle: null,
      inappBody: null,
      inappLink: null,
    },
  } satisfies DeliveryToSend;

  it('warns that the host refused for its sending limit', async () => {
    const { handler, logger } = handlerRefusedWith({
      code: 'EENVELOPE',
      responseCode: 451,
      command: 'RCPT TO',
      response: '451 4.7.1 Sending rate exceeded',
    });
    const result = await handler.send(delivery, { signal: new AbortController().signal });
    expect(result.outcome).toBe('throttled');
    expect(logger.warn).toHaveBeenCalledWith(
      'the SMTP server refused for its sending limit',
      expect.objectContaining({ errorCode: 'SMTP_RATE_LIMITED', providerStatus: '451' }),
    );
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('logs a plain 4xx as an attempt to be retried', async () => {
    const { handler, logger } = handlerRefusedWith({
      code: 'EENVELOPE',
      responseCode: 421,
      command: 'RCPT TO',
      response: '421 try again later',
    });
    const result = await handler.send(delivery, { signal: new AbortController().signal });
    expect(result.outcome).toBe('retry');
    expect(logger.info).toHaveBeenCalledWith('SMTP attempt to be retried', expect.anything());
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
