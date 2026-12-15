/**
 * What pg-boss keeps of a failed job. pg-boss serialises the error a handler throws
 * (serialize-error: every enumerable field, and the cause) into pgboss.job.output, which
 * stays in the database with the job until pg-boss deletes it. So a handler's error is
 * replaced by a plain one before pg-boss sees it: its name, its code if it has one, and
 * its message and stack with phone numbers and e-mail addresses masked. Never a cause,
 * nor a PostgreSQL error's detail ("Failing row contains (...)"), nor any other field.
 *
 * Job payloads themselves hold ids only (delivery-queue.ts, webhook-queue.ts); the
 * scheduled jobs carry none.
 */
import { redactString } from '../logging/redact.js';

export function jobFailure(error: unknown): Error {
  const original = error instanceof Error ? error : new Error(String(error));
  const safe = new Error(redactString(original.message));
  safe.name = original.name;
  const { code } = original as { code?: unknown };
  if (typeof code === 'string') Object.assign(safe, { code });
  const frames = (original.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line));
  safe.stack = [`${safe.name}: ${safe.message}`, ...frames.map(redactString)].join('\n');
  return safe;
}

/** The handler, with any error it throws replaced by jobFailure(error). */
export function safeJobHandler<F extends (...args: never[]) => Promise<unknown>>(handler: F): F {
  const wrapped = async (...args: Parameters<F>): Promise<unknown> => {
    try {
      return await handler(...args);
    } catch (error) {
      throw jobFailure(error);
    }
  };
  return wrapped as F;
}
