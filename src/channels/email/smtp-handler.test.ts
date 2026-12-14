import { mapSmtpError } from './smtp-handler.js';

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
  });
});
