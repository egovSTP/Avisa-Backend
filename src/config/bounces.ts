import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { EnvValidationError } from './env.js';

/**
 * The bounce job (T3.3), read by the worker only. Documented in .env.example.
 *
 * The bounces mailbox (the Return-Path of every e-mail, SMTP_RETURN_PATH) is read over
 * IMAP with TLS (port 993) and a password, as on the hosting provider (SiteGround). The
 * password comes from the environment (the vault in production) and is never logged.
 * Without BOUNCE_IMAP_HOST the job does not run: e-mails then stay sent.
 */
export interface BounceConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  /** Where bounces arrive. */
  mailbox: string;
  /** Where a processed bounce is moved: never deleted. */
  processedFolder: string;
  /** Where anything else is moved (not a DSN, or not about one of our e-mails). */
  ignoredFolder: string;
  pollIntervalSeconds: number;
  /** Messages handled per poll; the rest wait for the next. */
  batchSize: number;
  /** Hard bounces (other than 5.1.x) within windowDays that suppress an address. */
  suppressAfter: number;
  windowDays: number;
  tlsCa?: string;
  /** Accept a certificate nobody vouches for (a local test server). Never in production. */
  tlsAllowUntrusted: boolean;
  connectTimeoutMs: number;
}

const wholeNumber = (min: number, max: number, fallback: number) => {
  const message = `must be a whole number between ${String(min)} and ${String(max)}`;
  return z.coerce
    .number({ error: message })
    .int(message)
    .min(min, message)
    .max(max, message)
    .default(fallback);
};

const folder = (fallback: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\p{Cc}*%]+$/u, 'must be a folder name without control characters, * or %')
    .default(fallback);

const schema = z.object({
  BOUNCE_IMAP_HOST: z.string().trim().min(1),
  BOUNCE_IMAP_PORT: wholeNumber(1, 65_535, 993),
  BOUNCE_IMAP_USER: z.string().trim().min(1),
  BOUNCE_IMAP_PASSWORD: z.string().min(1),
  BOUNCE_IMAP_MAILBOX: folder('INBOX'),
  BOUNCE_IMAP_PROCESSED_FOLDER: folder('Processados'),
  BOUNCE_IMAP_IGNORED_FOLDER: folder('Ignorados'),
  BOUNCE_POLL_INTERVAL_SECONDS: wholeNumber(30, 86_400, 300),
  BOUNCE_BATCH_SIZE: wholeNumber(1, 1_000, 200),
  BOUNCE_SUPPRESS_AFTER: wholeNumber(1, 100, 3),
  BOUNCE_SUPPRESS_WINDOW_DAYS: wholeNumber(1, 365, 30),
  BOUNCE_IMAP_TLS_CA_FILE: z.string().optional(),
  BOUNCE_IMAP_TLS_ALLOW_UNTRUSTED: z
    .enum(['true', 'false'], { error: 'must be true or false' })
    .transform((value) => value === 'true')
    .default(false),
  BOUNCE_IMAP_CONNECT_TIMEOUT_MS: wholeNumber(500, 60_000, 10_000),
});

function blank(value: string | undefined): boolean {
  return value === undefined || value.trim() === '';
}

/** Null when BOUNCE_IMAP_HOST is not set; otherwise the configuration, or every problem. */
export function parseBounceConfig(
  raw: Record<string, string | undefined>,
  nodeEnv: string,
): BounceConfig | null {
  if (blank(raw.BOUNCE_IMAP_HOST)) return null;
  const input = Object.fromEntries(
    Object.entries(raw).filter(([key, value]) => key.startsWith('BOUNCE_') && !blank(value)),
  );
  const problems: string[] = [];
  const result = schema.safeParse(input);
  if (!result.success) {
    for (const issue of result.error.issues) {
      const name = issue.path.map(String).join('.') || '(root)';
      problems.push(name in input ? `${name}: ${issue.message}` : `${name}: is required`);
    }
  }
  let tlsCa: string | undefined;
  const caFile = raw.BOUNCE_IMAP_TLS_CA_FILE;
  if (!blank(caFile) && caFile !== undefined) {
    if (existsSync(caFile)) tlsCa = readFileSync(caFile, 'utf8');
    else problems.push('BOUNCE_IMAP_TLS_CA_FILE: no such file');
  }
  if (result.success && result.data.BOUNCE_IMAP_TLS_ALLOW_UNTRUSTED && nodeEnv === 'production') {
    problems.push('BOUNCE_IMAP_TLS_ALLOW_UNTRUSTED: must not be true in production');
  }
  if (
    result.success &&
    new Set([
      result.data.BOUNCE_IMAP_MAILBOX,
      result.data.BOUNCE_IMAP_PROCESSED_FOLDER,
      result.data.BOUNCE_IMAP_IGNORED_FOLDER,
    ]).size < 3
  ) {
    problems.push('BOUNCE_IMAP_*: the mailbox and the two folders must all be different');
  }
  if (problems.length > 0 || !result.success) throw new EnvValidationError(problems);

  const env = result.data;
  return {
    host: env.BOUNCE_IMAP_HOST,
    port: env.BOUNCE_IMAP_PORT,
    user: env.BOUNCE_IMAP_USER,
    password: env.BOUNCE_IMAP_PASSWORD,
    mailbox: env.BOUNCE_IMAP_MAILBOX,
    processedFolder: env.BOUNCE_IMAP_PROCESSED_FOLDER,
    ignoredFolder: env.BOUNCE_IMAP_IGNORED_FOLDER,
    pollIntervalSeconds: env.BOUNCE_POLL_INTERVAL_SECONDS,
    batchSize: env.BOUNCE_BATCH_SIZE,
    suppressAfter: env.BOUNCE_SUPPRESS_AFTER,
    windowDays: env.BOUNCE_SUPPRESS_WINDOW_DAYS,
    ...(tlsCa === undefined ? {} : { tlsCa }),
    tlsAllowUntrusted: env.BOUNCE_IMAP_TLS_ALLOW_UNTRUSTED,
    connectTimeoutMs: env.BOUNCE_IMAP_CONNECT_TIMEOUT_MS,
  };
}
