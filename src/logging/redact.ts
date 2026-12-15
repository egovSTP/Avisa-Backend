/**
 * Redaction of personal data and secrets before anything is logged (CLAUDE.md, rules 6 and 7).
 *
 * - Fields named body, text, html or variables (message content) are replaced whole.
 * - Authorization, X-API-Key, X-JWT-Assertion, X-PDI-Gateway-Secret and other credential headers are replaced whole.
 * - In every other string, e-mail addresses keep the first letter of the local part
 *   (j***@example.org) and phone numbers keep their first two and last two digits
 *   (99***45).
 *
 * Phone numbers are recognised by shape: 7 to 15 digits, optionally with a leading +
 * and single spaces between digits, not touching letters, dots or dashes. So dates,
 * UUIDs and IP addresses are left alone, while other long digit runs (a payment
 * reference, say) are masked too: masking too much is the safe side.
 * Numbers that are not strings (durations, counts, status codes) are never touched.
 *
 * PostgreSQL errors (pg's DatabaseError) lose detail, where and internalQuery: a check
 * violation's detail is "Failing row contains (...)", the whole row, message text
 * included, which no pattern could mask. Their code, constraint, table and column stay.
 */

export const REDACTED = '[REDACTED]';

/** Message content: never logged. Compared in lower case. */
const CONTENT_FIELDS = new Set(['body', 'text', 'html', 'variables']);

/** Credentials: never logged. Compared in lower case. */
const SECRET_FIELDS = new Set([
  'authorization',
  'proxy-authorization',
  'x-jwt-assertion',
  'x-pdi-gateway-secret',
  'x-api-key',
  'cookie',
  'set-cookie',
]);

/** Fields of a PostgreSQL error that may quote row values or SQL. */
const DATABASE_ERROR_FIELDS = new Set(['detail', 'where', 'internalQuery']);

const MAX_DEPTH = 10;

/** pg's DatabaseError, recognised by shape: a severity and a five-character SQLSTATE. */
export function isDatabaseError(value: unknown): value is Error & { code: string } {
  if (!(value instanceof Error)) return false;
  const { severity, code } = value as { severity?: unknown; code?: unknown };
  return typeof severity === 'string' && typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code);
}

const EMAIL =
  /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const PHONE = /(?<![\w+.-])\+?\d(?: ?\d){6,14}(?![\w.-])/g;

/** 99***45 from any phone number; *** when there are too few digits to keep any. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length <= 4 ? '***' : `${digits.slice(0, 2)}***${digits.slice(-2)}`;
}

/** j***@example.org */
export function maskEmail(email: string): string {
  return email.replace(new RegExp(EMAIL.source), '$1***@$2');
}

/** Masks every e-mail address and phone number inside a string. */
export function redactString(value: string): string {
  return value.replace(EMAIL, '$1***@$2').replace(PHONE, (match) => maskPhone(match));
}

function isSensitiveField(key: string): boolean {
  const name = key.toLowerCase();
  return CONTENT_FIELDS.has(name) || SECRET_FIELDS.has(name);
}

/**
 * Returns a redacted copy of any value. Never changes the value it is given, so objects
 * the application still uses (request headers, for instance) stay intact.
 */
export function redact(value: unknown, key?: string): unknown {
  return redactValue(value, key, new WeakSet(), 0);
}

function redactValue(
  value: unknown,
  key: string | undefined,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (key !== undefined && isSensitiveField(key) && value !== undefined && value !== null) {
    return REDACTED;
  }
  if (typeof value === 'string') return redactString(value);
  if (typeof value !== 'object' || value === null) return value;

  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Truncated]';
  if (value instanceof Date) return value;
  if (Buffer.isBuffer(value)) return `[Buffer ${String(value.length)} bytes]`;

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, undefined, seen, depth + 1));
    }
    // Error properties are not enumerable: copy them, or JSON shows {}.
    const source: Record<string, unknown> = Object.fromEntries(Object.entries(value));
    if (value instanceof Error) {
      Object.assign(source, { name: value.name, message: value.message, stack: value.stack });
    }
    const copy: Record<string, unknown> = {};
    const databaseError = isDatabaseError(value);
    for (const [field, fieldValue] of Object.entries(source)) {
      copy[field] =
        databaseError && DATABASE_ERROR_FIELDS.has(field) && fieldValue !== undefined
          ? REDACTED
          : redactValue(fieldValue, field, seen, depth + 1);
    }
    if (value instanceof Error && value.cause !== undefined) {
      copy.cause = redactValue(value.cause, 'cause', seen, depth + 1);
    }
    return copy;
  } finally {
    seen.delete(value);
  }
}

/** Fields of a log entry that are left as they are. */
const UNREDACTED_LOG_FIELDS = new Set(['level', 'requestId', 'service', 'timestamp']);

/**
 * Redacts a winston log entry in place, field by field. Nested objects are replaced by
 * redacted copies; winston's internal Symbol keys are kept.
 */
export function redactLogEntry<T extends Record<string, unknown>>(entry: T): T {
  const target = entry as Record<string, unknown>;
  for (const [field, value] of Object.entries(target)) {
    if (!UNREDACTED_LOG_FIELDS.has(field)) {
      target[field] = redact(value, field);
    }
  }
  return entry;
}
