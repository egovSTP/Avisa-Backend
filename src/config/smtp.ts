import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { EnvValidationError } from './env.js';

/**
 * SMTP configuration for the e-mail handler (T3.1), read by the worker only. Documented
 * in .env.example.
 *
 * One SMTP server (the hosting provider's), on port 587 with STARTTLS required: a server
 * that does not offer STARTTLS is never sent to in plain text. Each e-mail sender
 * (email_senders.credential_ref) may log in with its own credentials, read from
 * <REF>_USER and <REF>_PASSWORD; the global default sender uses the reference SMTP, so
 * SMTP_USER and SMTP_PASSWORD. A credential is read when it is first needed, so a sender
 * added later (T4.1) needs only its variables, not a new release.
 *
 * Secrets come from the environment (the vault in production) and are never logged or
 * echoed in an error message (CLAUDE.md, rule 7).
 */

/** The credential reference of the global default sender: SMTP_USER / SMTP_PASSWORD. */
export const DEFAULT_CREDENTIAL_REF = 'SMTP';

export interface SmtpCredentials {
  user: string;
  password: string;
}

export interface SmtpConfig {
  host: string;
  port: number;
  /**
   * Last resort only: the global default sender lives in the database
   * (settings.default_email_sender_id, changed from the admin dashboard). This is used
   * when a delivery has no sender at all, i.e. the database has none set.
   */
  defaultFrom: string;
  /** Right-hand side of every Message-ID: <delivery id>@<domain>. */
  messageIdDomain: string;
  /**
   * The SMTP envelope sender (Return-Path) of every e-mail: the bounces mailbox the
   * bounce job reads (T3.3). Null: each e-mail's own From address (SMTP_RETURN_PATH=sender),
   * for a server that refuses an envelope sender other than the logged-in mailbox.
   */
  returnPath: string | null;
  /** Extra CA certificates (PEM) to trust, e.g. an internal CA in staging. */
  tlsCa?: string;
  /** Accept a certificate nobody vouches for (Mailpit's self-signed one). Never in production. */
  tlsAllowUntrusted: boolean;
  /** Connections per credential's pool. */
  maxConnections: number;
  connectTimeoutMs: number;
  /** Idle socket timeout during the SMTP conversation. */
  timeoutMs: number;
  /** Credentials for a reference (DEFAULT_CREDENTIAL_REF or an email_senders.credential_ref). */
  credentials(ref: string): SmtpCredentials | null;
}

/** An email_senders.credential_ref: the prefix of environment variable names. */
export const CREDENTIAL_REF = /^[A-Z][A-Z0-9_]{0,62}$/;

const wholeNumber = (min: number, max: number, fallback: number) => {
  const message = `must be a whole number between ${String(min)} and ${String(max)}`;
  return z.coerce
    .number({ error: message })
    .int(message)
    .min(min, message)
    .max(max, message)
    .default(fallback);
};

const address = z
  .email({ error: 'must be an e-mail address' })
  .transform((value) => value.toLowerCase());

const schema = z.object({
  SMTP_HOST: z.string().trim().min(1),
  SMTP_PORT: wholeNumber(1, 65_535, 587),
  SMTP_DEFAULT_FROM: address.default('noreply@avisa.gov.st'),
  SMTP_MESSAGE_ID_DOMAIN: z
    .string()
    .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, 'must be a domain name in lower case')
    .default('avisa.gov.st'),
  SMTP_RETURN_PATH: z
    .union([z.literal('sender'), address], {
      error: "must be an e-mail address, or sender to use each e-mail's From address",
    })
    .default('bounces@avisa.gov.st'),
  SMTP_TLS_CA_FILE: z.string().optional(),
  SMTP_TLS_ALLOW_UNTRUSTED: z
    .enum(['true', 'false'], { error: 'must be true or false' })
    .transform((value) => value === 'true')
    .default(false),
  SMTP_POOL_MAX_CONNECTIONS: wholeNumber(1, 20, 2),
  SMTP_CONNECT_TIMEOUT_MS: wholeNumber(500, 60_000, 10_000),
  SMTP_TIMEOUT_MS: wholeNumber(1_000, 300_000, 30_000),
});

function blank(value: string | undefined): boolean {
  return value === undefined || value.trim() === '';
}

/**
 * Null when SMTP_HOST is not set (no real e-mail handler). Otherwise the configuration,
 * or EnvValidationError listing every problem (names only, never values).
 */
export function parseSmtpConfig(
  raw: Record<string, string | undefined>,
  nodeEnv: string,
): SmtpConfig | null {
  if (blank(raw.SMTP_HOST)) return null;
  const input = Object.fromEntries(
    Object.entries(raw).filter(([key, value]) => key.startsWith('SMTP_') && !blank(value)),
  );

  const problems: string[] = [];
  const result = schema.safeParse(input);
  if (!result.success) {
    for (const issue of result.error.issues) {
      const name = issue.path.map(String).join('.') || '(root)';
      problems.push(name in input ? `${name}: ${issue.message}` : `${name}: is required`);
    }
  }
  for (const name of ['SMTP_USER', 'SMTP_PASSWORD']) {
    if (blank(raw[name])) problems.push(`${name}: is required (the default sender's login)`);
  }
  let tlsCa: string | undefined;
  const caFile = raw.SMTP_TLS_CA_FILE;
  if (!blank(caFile) && caFile !== undefined) {
    if (existsSync(caFile)) tlsCa = readFileSync(caFile, 'utf8');
    else problems.push('SMTP_TLS_CA_FILE: no such file');
  }
  if (result.success && result.data.SMTP_TLS_ALLOW_UNTRUSTED && nodeEnv === 'production') {
    problems.push('SMTP_TLS_ALLOW_UNTRUSTED: must not be true in production');
  }
  if (problems.length > 0 || !result.success) throw new EnvValidationError(problems);

  const env = result.data;
  return {
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    defaultFrom: env.SMTP_DEFAULT_FROM,
    messageIdDomain: env.SMTP_MESSAGE_ID_DOMAIN,
    returnPath: env.SMTP_RETURN_PATH === 'sender' ? null : env.SMTP_RETURN_PATH,
    ...(tlsCa === undefined ? {} : { tlsCa }),
    tlsAllowUntrusted: env.SMTP_TLS_ALLOW_UNTRUSTED,
    maxConnections: env.SMTP_POOL_MAX_CONNECTIONS,
    connectTimeoutMs: env.SMTP_CONNECT_TIMEOUT_MS,
    timeoutMs: env.SMTP_TIMEOUT_MS,
    credentials: (ref) => credentialsFrom(raw, ref),
  };
}

/** <REF>_USER and <REF>_PASSWORD, read now; null if the reference or a variable is missing. */
export function credentialsFrom(
  raw: Record<string, string | undefined>,
  ref: string,
): SmtpCredentials | null {
  if (!CREDENTIAL_REF.test(ref)) return null;
  const user = raw[`${ref}_USER`]?.trim();
  const password = raw[`${ref}_PASSWORD`];
  if (user === undefined || user === '' || password === undefined || password === '') return null;
  return { user, password };
}
