import { Writable } from 'node:stream';
import pg from 'pg';
import winston from 'winston';
import { requestContext } from './context.js';
import { createLogger } from './logger.js';
import {
  REDACTED,
  isDatabaseError,
  maskEmail,
  maskPhone,
  redact,
  redactLogEntry,
  redactString,
} from './redact.js';

describe('maskPhone', () => {
  it.each([
    ['9912345', '99***45'],
    ['+239 991 2345', '23***45'],
    ['2399912345', '23***45'],
    ['1234', '***'],
  ])('masks %s as %s', (phone, masked) => {
    expect(maskPhone(phone)).toBe(masked);
  });
});

describe('maskEmail', () => {
  it.each([
    ['joao@example.org', 'j***@example.org'],
    ['maria.santos+avisa@financas.gov.st', 'm***@financas.gov.st'],
    ['j@example.org', 'j***@example.org'],
  ])('masks %s as %s', (email, masked) => {
    expect(maskEmail(email)).toBe(masked);
  });
});

describe('redactString', () => {
  it('masks phone numbers and e-mail addresses inside text', () => {
    expect(redactString('SMS to +239 991 2345 and copy to joao.silva@example.org')).toBe(
      'SMS to 23***45 and copy to j***@example.org',
    );
  });

  it('masks a phone number in a query string', () => {
    expect(redactString('/notifications?to=9912345&page=2')).toBe(
      '/notifications?to=99***45&page=2',
    );
  });

  it.each([
    ['a timestamp', '2026-12-10T14:29:55.688Z'],
    ['a UUID', '3fa85f64-5717-4562-b3fc-2c963f66afa6'],
    ['a UUID with an all-digit group', '12345678-1234-4234-8234-123456789012'],
    ['an IP address', '192.168.100.200'],
    ['a short number', 'retry 3 of 5 after 30000 ms'],
    ['a version', 'PostgreSQL 19.0'],
  ])('leaves %s alone', (_what, text) => {
    expect(redactString(text)).toBe(text);
  });
});

describe('redact', () => {
  it('replaces Authorization and X-JWT-Assertion headers, whatever their case', () => {
    expect(
      redact({
        Authorization: 'Bearer abc.def.ghi',
        'x-jwt-assertion': 'eyJhbGciOi.payload.signature',
        'X-JWT-Assertion': 'eyJhbGciOi.payload.signature',
        host: 'avisa.local',
      }),
    ).toEqual({
      Authorization: REDACTED,
      'x-jwt-assertion': REDACTED,
      'X-JWT-Assertion': REDACTED,
      host: 'avisa.local',
    });
  });

  it('replaces body, text, html and variables at any depth', () => {
    expect(
      redact({
        notification: {
          to: '9912345',
          email: { html: '<p>Olá</p>', text: 'Olá' },
          sms: { body: 'O seu código é 482913' },
          variables: { nome: 'Maria', codigo: '482913' },
        },
        list: [{ Body: 'x' }],
      }),
    ).toEqual({
      notification: {
        to: '99***45',
        email: { html: REDACTED, text: REDACTED },
        sms: { body: REDACTED },
        variables: REDACTED,
      },
      list: [{ Body: REDACTED }],
    });
  });

  it('does not change the object it is given', () => {
    const headers = { authorization: 'Bearer abc', 'x-request-id': 'r1' };
    const original = structuredClone(headers);

    redact({ headers });

    expect(headers).toEqual(original);
  });

  it('leaves numbers, booleans and null alone', () => {
    expect(redact({ durationMs: 12345678, ok: true, missing: null, status: 503 })).toEqual({
      durationMs: 12345678,
      ok: true,
      missing: null,
      status: 503,
    });
  });

  it('turns errors into plain objects and masks their message and stack', () => {
    const error = Object.assign(new Error('could not send to 9912345'), { code: 'EPROVIDER' });

    const result = redact(error) as Record<string, unknown>;

    expect(result).toMatchObject({
      name: 'Error',
      message: 'could not send to 99***45',
      code: 'EPROVIDER',
    });
    expect(result.stack).toContain('99***45');
    expect(result.stack).not.toContain('9912345');
  });

  it('follows an error cause', () => {
    const error = new Error('outer', { cause: new Error('inner for joao@example.org') });

    expect(redact(error)).toMatchObject({ cause: { message: 'inner for j***@example.org' } });
  });

  it('survives circular references', () => {
    const node: Record<string, unknown> = { to: '9912345' };
    node.self = node;

    expect(redact(node)).toEqual({ to: '99***45', self: '[Circular]' });
  });
});

describe('redactLogEntry', () => {
  it('keeps the request id, level and winston symbols, and redacts the rest', () => {
    const level = Symbol.for('level');
    const entry: Record<string | symbol, unknown> = {
      level: 'info',
      message: 'sent to 9912345',
      requestId: '20261210123456',
      headers: { authorization: 'Bearer x' },
      [level]: 'info',
    };

    redactLogEntry(entry as Record<string, unknown>);

    expect(entry).toEqual({
      level: 'info',
      message: 'sent to 99***45',
      requestId: '20261210123456',
      headers: { authorization: REDACTED },
      [level]: 'info',
    });
  });
});

describe('logger', () => {
  function capture(): { logger: winston.Logger; lines: () => Record<string, unknown>[] } {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk.toString());
        callback();
      },
    });
    const logger = createLogger({
      level: 'info',
      service: 'avisa-test',
      // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
      transports: [new winston.transports.Stream({ stream })],
    });
    return {
      logger,
      lines: () =>
        chunks
          .join('')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
    };
  }

  it('writes JSON lines with the request id and redacted fields', () => {
    const { logger, lines } = capture();

    requestContext.run({ requestId: 'req-1' }, () => {
      logger.info('delivery accepted', {
        to: '+239 991 2345',
        email: 'maria@example.org',
        text: 'O seu código é 482913',
        headers: { 'X-JWT-Assertion': 'eyJ.payload.sig' },
      });
    });

    expect(lines()).toEqual([
      expect.objectContaining({
        level: 'info',
        message: 'delivery accepted',
        service: 'avisa-test',
        requestId: 'req-1',
        to: '23***45',
        email: 'm***@example.org',
        text: REDACTED,
        headers: { 'X-JWT-Assertion': REDACTED },
        timestamp: expect.any(String) as string,
      }),
    ]);
  });

  it('logs an error with its stack, redacted', () => {
    const { logger, lines } = capture();

    logger.error('send failed', { error: new Error('Unitel refused 9912345') });

    const [line] = lines();
    expect(line?.error).toMatchObject({ message: 'Unitel refused 99***45' });
    expect(JSON.stringify(line)).not.toContain('9912345');
  });

  it('drops the row a PostgreSQL error quotes, keeping its code and constraint', () => {
    const { logger, lines } = capture();
    const error = new pg.DatabaseError(
      'new row for relation "notification_contents" violates check constraint "x"',
      0,
      'error',
    );
    Object.assign(error, {
      severity: 'ERROR',
      code: '23514',
      constraint: 'notification_contents_email_complete',
      table: 'notification_contents',
      detail: 'Failing row contains (0193, null, O seu código é 482913, Pagamento recebido).',
      where: 'SQL statement "UPDATE notification_contents SET sms_text = \'Olá Maria\'"',
    });

    logger.error('request failed', { error });

    const [line] = lines();
    expect(line?.error).toMatchObject({
      code: '23514',
      constraint: 'notification_contents_email_complete',
      table: 'notification_contents',
      detail: REDACTED,
      where: REDACTED,
    });
    expect(JSON.stringify(line)).not.toMatch(/482913|Pagamento|Maria/);
  });
});

describe('isDatabaseError', () => {
  it('recognises pg errors by their severity and SQLSTATE, not other errors', () => {
    const database = Object.assign(new pg.DatabaseError('x', 0, 'error'), {
      severity: 'ERROR',
      code: '23505',
    });
    expect(isDatabaseError(database)).toBe(true);
    expect(isDatabaseError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBe(false);
    expect(isDatabaseError({ severity: 'ERROR', code: '23505' })).toBe(false);
  });
});
