import pg from 'pg';
import { serializeError } from 'serialize-error';
import { jobFailure, safeJobHandler } from './job-errors.js';

describe('jobFailure', () => {
  it('keeps the name, the code and the masked message; drops every other field', () => {
    const error = Object.assign(new pg.DatabaseError('duplicate key for 9912345', 0, 'error'), {
      severity: 'ERROR',
      code: '23505',
      detail: 'Key (recipient_email)=(joana.silva@example.org) already exists.',
      cause: new Error('O seu código é 482913'),
    });

    const safe = jobFailure(error);

    expect(safe.name).toBe('error');
    expect(safe.message).toBe('duplicate key for 99***45');
    expect((safe as Error & { code?: string }).code).toBe('23505');
    expect(safe.cause).toBeUndefined();
    expect(Object.keys(safe).sort()).toEqual(['code', 'name']);
  });

  it('leaves nothing personal in what pg-boss stores (serialize-error)', () => {
    const error = Object.assign(new Error('refused 9912345'), {
      detail: 'Failing row contains (O seu código é 482913)',
      recipient: 'joana.silva@example.org',
      cause: new Error('Olá Maria'),
    });

    const stored = JSON.stringify(serializeError(jobFailure(error)));

    expect(stored).toContain('refused 99***45');
    expect(stored).not.toMatch(/joana|482913|9912345|Maria|detail|cause/);
  });

  it('keeps the stack frames under the masked first line', () => {
    const safe = jobFailure(new Error('SMTP 550 for joana.silva@example.org'));

    const [first, ...frames] = (safe.stack ?? '').split('\n');
    expect(first).toBe('Error: SMTP 550 for j***@example.org');
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((line) => /^\s+at /.test(line))).toBe(true);
    expect(safe.stack).not.toContain('joana');
  });

  it('turns a thrown value that is not an Error into one', () => {
    expect(jobFailure('call 9912345').message).toBe('call 99***45');
  });
});

describe('safeJobHandler', () => {
  it('returns what the handler returns', async () => {
    const handler = safeJobHandler(async (n: number) => Promise.resolve(n * 2));
    await expect(handler(21)).resolves.toBe(42);
  });

  it('rethrows the safe error', async () => {
    const handler = safeJobHandler(async () => {
      await Promise.resolve();
      throw Object.assign(new Error('failed for 9912345'), { detail: 'O seu código é 482913' });
    });
    const thrown = await handler().catch((error: unknown) => error as Error & { detail?: string });
    expect(thrown.message).toBe('failed for 99***45');
    expect(thrown.detail).toBeUndefined();
  });
});
