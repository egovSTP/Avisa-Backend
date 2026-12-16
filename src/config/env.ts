import { existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { z } from 'zod';
import { emailRateBudget } from '../channels/email/rate-budget.js';

/**
 * Environment configuration, validated once at start-up.
 *
 * Every variable is documented in .env.example. Add new variables in both places.
 * Values are never echoed back in error messages: some of them hold credentials.
 */

/** Comma-separated list; blanks around items and empty items are dropped. */
const csv = (message = 'must be a comma-separated list') =>
  z.string({ error: message }).transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== ''),
  );

const httpUrl = (message = 'must be an http(s) URL') =>
  z.url({ protocol: /^https?$/, error: message });

const seconds = (max: number) =>
  z.coerce
    .number({ error: `must be a whole number of seconds between 0 and ${String(max)}` })
    .int(`must be a whole number of seconds between 0 and ${String(max)}`)
    .min(0, `must be a whole number of seconds between 0 and ${String(max)}`)
    .max(max, `must be a whole number of seconds between 0 and ${String(max)}`);

/** An IP address or a CIDR block (10.0.0.0/24, 2001:db8::/32). */
function isIpOrCidr(entry: string): boolean {
  const [address = '', prefix, ...rest] = entry.split('/');
  const family = isIP(address);
  if (family === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

const headerName = z
  .string()
  .regex(/^[A-Za-z0-9-]+$/, 'must be an HTTP header name (letters, digits and dashes)')
  .transform((name) => name.toLowerCase());

/**
 * Authentication (ADR 0004, ADR 0006). Two ways in:
 * - API_KEY_HEADER, PDI_*: State systems on the exposed API, through the PDI, with the
 *   API key Avisa issued them; optional checks that the call came from the PDI.
 * - AUTENTICA_*, FRONTEND_URL, SESSION_*: people using Avisa-Frontend. Avisa is the
 *   confidential OIDC client of Autentica and keeps their session (ADR 0006).
 */
const authSchema = {
  API_KEY_HEADER: z
    .string()
    .regex(/^[A-Za-z0-9-]+$/, 'must be an HTTP header name (letters, digits and dashes)')
    .default('X-API-Key'),
  PDI_ALLOWED_IPS: csv()
    .refine((entries) => entries.every(isIpOrCidr), {
      error: 'must be a comma-separated list of IP addresses or CIDR blocks',
    })
    .optional(),
  PDI_GATEWAY_SECRET: z
    .string()
    .min(32, 'must be at least 32 characters (e.g. openssl rand -hex 32)')
    .optional(),
  PDI_GATEWAY_SECRET_HEADER: headerName.default('x-pdi-gateway-secret'),

  AUTENTICA_ISSUER: httpUrl(),
  AUTENTICA_JWKS_URL: httpUrl().optional(),
  AUTENTICA_CLIENT_ID: z.string({ error: 'is required' }).min(1, 'is required'),
  AUTENTICA_AUDIENCE: z.string().optional(),
  AUTENTICA_JWT_ALGORITHMS: csv().default(['RS256']),

  AUTH_CLOCK_TOLERANCE_SECONDS: seconds(300).default(30),
  AUTH_SERVICE_ACCOUNT_PREFIX: z.string().default('service-account-'),
  AUTH_CLAIM_INSTITUTION_ID: csv().default(['InstitutionId', 'institutionId', 'institution_id']),
  AUTH_CLAIM_INSTITUTION_NAME: csv().default(['institutionName', 'institution_name']),
  AUTH_ROLE_ADMIN: z.string().default('avisa-admin'),
  AUTH_ROLE_INSTITUTION_MANAGER: z.string().default('avisa-institution-manager'),

  // Login of Avisa-Frontend (ADR 0006). FRONTEND_URL, AUTENTICA_CLIENT_SECRET and
  // SESSION_SECRET go together: without them /auth answers 503 and no person can sign in
  // (the worker and the exposed API do not need them).
  FRONTEND_URL: httpUrl().optional(),
  AUTENTICA_CLIENT_SECRET: z.string().min(1, 'is required').optional(),
  AUTENTICA_REDIRECT_URI: httpUrl().optional(),
  AUTENTICA_SCOPES: z.string().default('openid profile email'),
  SESSION_SECRET: z
    .string()
    .min(32, 'must be at least 32 characters (e.g. openssl rand -base64 32)')
    .optional(),
  SESSION_IDLE_MINUTES: z.coerce
    .number({ error: 'must be a whole number of minutes between 1 and 1440' })
    .int('must be a whole number of minutes between 1 and 1440')
    .min(1, 'must be a whole number of minutes between 1 and 1440')
    .max(1440, 'must be a whole number of minutes between 1 and 1440')
    .default(30),
  SESSION_ABSOLUTE_MINUTES: z.coerce
    .number({ error: 'must be a whole number of minutes between 5 and 10080' })
    .int('must be a whole number of minutes between 5 and 10080')
    .min(5, 'must be a whole number of minutes between 5 and 10080')
    .max(10_080, 'must be a whole number of minutes between 5 and 10080')
    .default(600),
  AUTH_POST_LOGOUT_PATH: z
    .string()
    .regex(/^\/[A-Za-z0-9/_-]*$/, 'must be a path on FRONTEND_URL, starting with /')
    .default('/sessao-terminada'),
};

const LOGIN_GROUP = ['FRONTEND_URL', 'AUTENTICA_CLIENT_SECRET', 'SESSION_SECRET'] as const;

/** A host the browser treats as a secure context over plain http. */
export function isLoopback(url: string): boolean {
  const host = new URL(url).hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

const wholeNumber = (min: number, max: number) => {
  const message = `must be a whole number between ${String(min)} and ${String(max)}`;
  return z.coerce.number({ error: message }).int(message).min(min, message).max(max, message);
};

/**
 * The delivery workers (T1.4): how many jobs each worker process runs at once per
 * channel, how many provider attempts a delivery gets, and the retry and expiry timing
 * set on the pg-boss queues at start-up.
 */
const deliverySchema = {
  DELIVERY_SMS_CONCURRENCY: wholeNumber(1, 100).default(5),
  DELIVERY_EMAIL_CONCURRENCY: wholeNumber(1, 100).default(5),
  DELIVERY_INAPP_CONCURRENCY: wholeNumber(1, 100).default(10),
  DELIVERY_SMS_MAX_ATTEMPTS: wholeNumber(1, 20).default(5),
  DELIVERY_EMAIL_MAX_ATTEMPTS: wholeNumber(1, 20).default(5),
  DELIVERY_INAPP_MAX_ATTEMPTS: wholeNumber(1, 20).default(3),
  // Lookups of a person by e-mail per dashboard user per hour (T9.1), found or not.
  PEOPLE_LOOKUP_HOURLY_LIMIT: wholeNumber(1, 1_000).default(30),
  // How often an idle in-app worker looks for jobs (T8.3): pg-boss's 2 s default alone
  // would use up the 2 s an inbox item may take to reach a connected person.
  DELIVERY_INAPP_POLLING_INTERVAL_MS: wholeNumber(500, 10_000).default(500),
  // Domains an in-app link may point to (T6.1): each allows itself and its subdomains.
  INAPP_LINK_DOMAINS: csv()
    .refine(
      (domains) =>
        domains.length > 0 && domains.every((d) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(d)),
      { error: 'must be a comma-separated list of domain names' },
    )
    .transform((domains) => domains.map((domain) => domain.toLowerCase()))
    .default(['gov.st']),
  DELIVERY_RETRY_DELAY_SECONDS: wholeNumber(1, 3600).default(30),
  DELIVERY_RETRY_DELAY_MAX_SECONDS: wholeNumber(1, 86_400).default(3600),
  DELIVERY_JOB_EXPIRE_SECONDS: wholeNumber(10, 3600).default(300),
  // How long an SMS Unitel accepted waits for proof of delivery or failure (T2.3). After
  // it, an unconfirmed event is recorded and the status stays sent.
  DELIVERY_CONFIRMATION_WINDOW_HOURS: wholeNumber(1, 720).default(24),
  // The worker's own /health/live and /health/ready (database, queue, SMTP login), for
  // the platform's probes. Not the API's PORT.
  WORKER_HEALTH_PORT: wholeNumber(1, 65_535).default(4001),
};

/** A host name (letters, digits, dots, dashes), an IP address or a CIDR block. */
function isHostOrCidr(entry: string): boolean {
  return (
    isIpOrCidr(entry) ||
    /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(
      entry,
    )
  );
}

/**
 * Status webhooks (T1.6, ADR 0005): the key that encrypts the signing secrets, how many
 * calls run at once per worker process, the retry policy, the call timeout and the
 * private addresses webhooks may reach (SSRF).
 */
const webhookSchema = {
  // 32 random bytes, base64 (openssl rand -base64 32). Optional here: the worker sends
  // no webhook and the CLI refuses to issue secrets without it.
  WEBHOOK_SECRETS_KEY: z
    .string()
    .refine(
      (value) => /^[A-Za-z0-9+/]+={0,2}$/.test(value) && Buffer.from(value, 'base64').length === 32,
      {
        error: 'must be 32 bytes in base64 (e.g. openssl rand -base64 32)',
      },
    )
    .optional(),
  WEBHOOK_CONCURRENCY: wholeNumber(1, 100).default(5),
  WEBHOOK_MAX_ATTEMPTS: wholeNumber(1, 50).default(10),
  WEBHOOK_MAX_AGE_HOURS: wholeNumber(1, 720).default(24),
  WEBHOOK_RETRY_DELAY_SECONDS: wholeNumber(1, 3600).default(30),
  WEBHOOK_RETRY_DELAY_MAX_SECONDS: wholeNumber(1, 86_400).default(3600),
  WEBHOOK_TIMEOUT_SECONDS: wholeNumber(1, 60).default(10),
  WEBHOOK_ALLOWED_HOSTS: csv()
    .refine((entries) => entries.every(isHostOrCidr), {
      error: 'must be a comma-separated list of host names, IP addresses or CIDR blocks',
    })
    .optional(),
};

const safetyMarginMessage = 'must be a number above 0 and at most 1';
const priorityReserveMessage = 'must be a number from 0 up to, but not including, 1';

/**
 * The hourly e-mail rate (T3.2): the provider's cap per hour, the share of it Avisa uses,
 * the share of that kept for high-priority e-mail, and the pause after the provider
 * refuses for being over its cap.
 */
const emailRateSchema = {
  EMAIL_RATE_LIMIT_PER_HOUR: wholeNumber(1, 100_000).default(400),
  EMAIL_RATE_SAFETY_MARGIN: z.coerce
    .number({ error: safetyMarginMessage })
    .gt(0, safetyMarginMessage)
    .max(1, safetyMarginMessage)
    .default(0.8),
  EMAIL_RATE_PRIORITY_RESERVE: z.coerce
    .number({ error: priorityReserveMessage })
    .min(0, priorityReserveMessage)
    .lt(1, priorityReserveMessage)
    .default(0.2),
  EMAIL_RATE_COOLDOWN_MINUTES: wholeNumber(1, 1440).default(15),
};

/** Five cron fields (minute hour day month weekday), as pg-boss schedule() takes them. */
const cronExpression = z
  .string()
  .trim()
  .regex(/^\S+( \S+){4}$/, 'must be a cron expression with five fields, e.g. 0 2 * * *');

/**
 * The admin API (T4.1) and the Institutions API it caches. The PDI application's
 * consumer key and secret get a token from Autentica (client credentials); the partner
 * API key goes in x-api-key. The three go together: without them the institutions cache
 * is not refreshed (the admin API still works on what it holds).
 */
const adminSchema = {
  INSTITUTION_API_URL: httpUrl().default('https://api-pdi.gov.st/search/1.0.0'),
  // Default: <AUTENTICA_ISSUER>/protocol/openid-connect/token
  INSTITUTION_API_TOKEN_URL: httpUrl().optional(),
  INSTITUTION_API_KEY: z.string().min(1, 'is required').optional(),
  PDI_CONSUMER_KEY: z.string().min(1, 'is required').optional(),
  PDI_CONSUMER_SECRET: z.string().min(1, 'is required').optional(),
  INSTITUTION_API_TIMEOUT_SECONDS: wholeNumber(1, 120).default(15),
  // UTC. Daily at 02:00 by default.
  INSTITUTION_SYNC_CRON: cronExpression.default('0 2 * * *'),
  // Domains an e-mail sender may be on.
  EMAIL_SENDER_ALLOWED_DOMAINS: csv()
    .refine((domains) => domains.length > 0 && domains.every((d) => /^[a-z0-9.-]+$/i.test(d)), {
      error: 'must be a comma-separated list of domain names',
    })
    .transform((domains) => domains.map((domain) => domain.toLowerCase()))
    .default(['avisa.gov.st']),
  // Test sends from the admin panel per person per day (UTC).
  ADMIN_TEST_SEND_DAILY_LIMIT: wholeNumber(0, 1000).default(10),
};

/**
 * Default limits per system (T4.2), for every system whose own limit (set through the
 * admin API) is null. Checked when a notification is requested; over a limit, 429.
 */
const limitsSchema = {
  // Notifications accepted per minute (sliding window).
  LIMIT_REQUESTS_PER_MINUTE: wholeNumber(1, 1_000_000).default(600),
  // SMS parts per day (UTC): sent (sms_usage_daily, every sender) plus still queued.
  LIMIT_SMS_PARTS_PER_DAY: wholeNumber(1, 10_000_000).default(2000),
  // E-mails per day (UTC): sent (usage_daily) plus still queued.
  LIMIT_EMAILS_PER_DAY: wholeNumber(1, 10_000_000).default(5000),
  // Notifications from one system to one recipient per hour (sliding window).
  LIMIT_MESSAGES_PER_RECIPIENT_PER_HOUR: wholeNumber(1, 100_000).default(10),
};

/**
 * Data retention (T4.3, docs/data-protection.md). Content is kept CONTENT_RETENTION_DAYS
 * (below); then the worker's purge job nulls it and replaces the recipient with its
 * masked form and an HMAC-SHA256 under RECIPIENT_HASH_KEY.
 */
const retentionSchema = {
  // 32 random bytes, base64 (openssl rand -base64 32). Optional here: without it the
  // worker does not purge (and logs an alert). Never change it once set: the hashes
  // already stored could no longer be matched.
  RECIPIENT_HASH_KEY: z
    .string()
    .refine(
      (value) => /^[A-Za-z0-9+/]+={0,2}$/.test(value) && Buffer.from(value, 'base64').length === 32,
      {
        error: 'must be 32 bytes in base64 (e.g. openssl rand -base64 32)',
      },
    )
    .optional(),
  // UTC. Daily at 03:30 by default: off-peak.
  RETENTION_PURGE_CRON: cronExpression.default('30 3 * * *'),
  // Notifications purged per transaction.
  RETENTION_PURGE_BATCH_SIZE: wholeNumber(1, 10_000).default(500),
};

const base64Key = z
  .string()
  .refine(
    (value) => /^[A-Za-z0-9+/]+={0,2}$/.test(value) && Buffer.from(value, 'base64').length === 32,
    { error: 'must be 32 bytes in base64 (e.g. openssl rand -base64 32)' },
  );

/**
 * Confidential messages (T9.2, ADR 0011): their content is encrypted at rest with
 * AES-256-GCM under CONTENT_ENCRYPTION_KEY, and purged after CONFIDENTIAL_RETENTION_DAYS.
 * Rotation: docs/data-protection.md.
 */
const confidentialSchema = {
  // 32 random bytes, base64. The API (to seal) and the worker (to deliver) both need it.
  // Without it a confidential send is refused (503). Losing it loses the unread messages:
  // keep it in the vault.
  CONTENT_ENCRYPTION_KEY: base64Key.optional(),
  // Earlier keys, comma-separated, kept only to open rows sealed before a rotation: for
  // CONFIDENTIAL_RETENTION_DAYS (and a day for the purge to run) after it, then removed.
  CONTENT_ENCRYPTION_PREVIOUS_KEYS: csv()
    .refine(
      (keys) =>
        keys.every(
          (value) =>
            /^[A-Za-z0-9+/]+={0,2}$/.test(value) && Buffer.from(value, 'base64').length === 32,
        ),
      { error: 'must be keys of 32 bytes in base64, comma-separated' },
    )
    .optional(),
  // Days a confidential message's content is kept, from its creation, read or not. Never
  // more than CONTENT_RETENTION_DAYS.
  CONFIDENTIAL_RETENTION_DAYS: wholeNumber(1, 3650).default(30),
  // The inbox page on FRONTEND_URL: the plain link in a confidential message's SMS and
  // e-mail notice (no token in it: the person signs in with Autentica).
  INBOX_PAGE_PATH: z
    .string()
    .regex(/^\/[A-Za-z0-9/_-]*$/, 'must be a path on FRONTEND_URL, starting with /')
    .default('/mensagens'),
};

/**
 * Group recipients (T6.2): Avisa reads Autentica's realm through the Keycloak Admin REST
 * API with its own confidential client (service account, read-only realm-management roles;
 * docs/autentica-groups.md). The client id and secret go together: without them a request
 * to a group is refused (400) and the worker fails any group delivery it meets.
 */
const groupsSchema = {
  AUTENTICA_ADMIN_CLIENT_ID: z.string().min(1, 'is required').optional(),
  AUTENTICA_ADMIN_CLIENT_SECRET: z.string().min(1, 'is required').optional(),
  // Keycloak's base URL for the Admin API (no /realms, no /admin). Default: the server of
  // AUTENTICA_ISSUER. The realm is always AUTENTICA_ISSUER's.
  AUTENTICA_ADMIN_URL: httpUrl().optional(),
  AUTENTICA_ADMIN_TIMEOUT_SECONDS: wholeNumber(1, 120).default(10),
  // The Keycloak user attribute with the person's institution id: Autentica's
  // INSTITUTION_CLAIM (mapped from AD company). Keep the two the same.
  AUTENTICA_INSTITUTION_ATTRIBUTE: z
    .string()
    .regex(/^[A-Za-z0-9_.-]{1,100}$/, 'must be a Keycloak attribute name')
    .default('institutionId'),
  // How long the worker reuses the members of a (client, role, institution); 0: never.
  GROUP_CACHE_SECONDS: wholeNumber(0, 3600).default(300),
  // Inbox items written per transaction when a group notification fans out.
  GROUP_FANOUT_CHUNK_SIZE: wholeNumber(1, 5000).default(250),
};

/**
 * Real time (T6.4): GET /me/notifications/stream (Server-Sent Events). The heartbeat
 * must stay below the smallest idle timeout between the browser and Avisa: nginx's
 * proxy_read_timeout (60 s by default) in front of Avisa-Frontend, the PDI's
 * http.socket.timeout (180 s, WSO2 APIM 4.5) for State portals.
 */
const inboxStreamSchema = {
  INBOX_STREAM_HEARTBEAT_SECONDS: wholeNumber(1, 55).default(20),
  // Open streams per person on one API instance; a new one closes the oldest.
  INBOX_STREAM_MAX_PER_USER: wholeNumber(1, 50).default(5),
  // Items sent on reconnect (Last-Event-ID) before the live events: the newest ones.
  INBOX_STREAM_RESUME_LIMIT: wholeNumber(1, 500).default(100),
};

const GROUPS_GROUP = ['AUTENTICA_ADMIN_CLIENT_ID', 'AUTENTICA_ADMIN_CLIENT_SECRET'] as const;
/** Autentica's own admin client: Avisa never signs in with it (T6.2). */
const AUTENTICA_PORTAL_CLIENT = 'iam-portal-admin';

const INSTITUTION_API_GROUP = [
  'INSTITUTION_API_KEY',
  'PDI_CONSUMER_KEY',
  'PDI_CONSUMER_SECRET',
] as const;

const envSchema = z
  .object({
    ...authSchema,
    ...deliverySchema,
    ...webhookSchema,
    ...emailRateSchema,
    ...adminSchema,
    ...limitsSchema,
    ...retentionSchema,
    ...confidentialSchema,
    ...groupsSchema,
    ...inboxStreamSchema,
    NODE_ENV: z
      .enum(['development', 'test', 'production'], {
        error: 'must be one of: development, test, production',
      })
      .default('development'),
    PORT: z.coerce
      .number({ error: 'must be a whole number between 1 and 65535' })
      .int('must be a whole number between 1 and 65535')
      .min(1, 'must be a whole number between 1 and 65535')
      .max(65535, 'must be a whole number between 1 and 65535')
      .default(4000),
    LOG_LEVEL: z
      .enum(['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly'], {
        error: 'must be one of: error, warn, info, http, verbose, debug, silly',
      })
      .default('info'),
    DATABASE_URL: z
      .string({ error: 'is required' })
      .regex(/^postgres(ql)?:\/\/\S+$/, 'must be a PostgreSQL connection URL (postgresql://...)'),
    // Days a notification's content (variables, rendered text) is kept before the
    // retention purge (T4.3) nulls it and masks the recipient. The delivery record stays.
    // PROVISIONAL: the retention period is still to be decided (README).
    CONTENT_RETENTION_DAYS: z.coerce
      .number({ error: 'must be a whole number of days between 1 and 3650' })
      .int('must be a whole number of days between 1 and 3650')
      .min(1, 'must be a whole number of days between 1 and 3650')
      .max(3650, 'must be a whole number of days between 1 and 3650')
      .default(90),
    // Most parts an SMS may take (GSM-7: 160 characters in one part, 153 per part when
    // longer). A longer text is refused with 400 when the notification is requested, never
    // truncated. Unitel bills every part.
    SMS_MAX_PARTS: wholeNumber(1, 10).default(3),
    // Swagger UI at /docs. Optional: on by default outside production, off in production
    // unless set to true (see apiDocsEnabled()).
    API_DOCS_ENABLED: z
      .enum(['true', 'false'], { error: 'must be true or false' })
      .transform((value) => value === 'true')
      .optional(),
    // Bearer token Prometheus sends to GET /metrics on the API (PORT) and the worker
    // (WORKER_HEALTH_PORT), ADR 0009. Without it /metrics answers 404.
    METRICS_TOKEN: z
      .string()
      .min(32, 'must be at least 32 characters (e.g. openssl rand -hex 32)')
      .regex(/^\S+$/, 'must not contain spaces')
      .optional(),
  })
  .superRefine((env, ctx) => {
    const set = LOGIN_GROUP.filter((name) => env[name] !== undefined);
    if (set.length > 0 && set.length < LOGIN_GROUP.length) {
      for (const name of LOGIN_GROUP.filter((n) => env[n] === undefined)) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: `is required with ${set.join(', ')} (the Avisa-Frontend login)`,
        });
      }
    }
    const institutionApi = INSTITUTION_API_GROUP.filter((name) => env[name] !== undefined);
    if (institutionApi.length > 0 && institutionApi.length < INSTITUTION_API_GROUP.length) {
      for (const name of INSTITUTION_API_GROUP.filter((n) => env[n] === undefined)) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: `is required with ${institutionApi.join(', ')} (the Institutions API)`,
        });
      }
    }
    const groups = GROUPS_GROUP.filter((name) => env[name] !== undefined);
    if (groups.length > 0 && groups.length < GROUPS_GROUP.length) {
      for (const name of GROUPS_GROUP.filter((n) => env[n] === undefined)) {
        ctx.addIssue({
          code: 'custom',
          path: [name],
          message: `is required with ${groups.join(', ')} (group recipients)`,
        });
      }
    }
    if (env.AUTENTICA_ADMIN_CLIENT_ID === AUTENTICA_PORTAL_CLIENT) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTENTICA_ADMIN_CLIENT_ID'],
        message: `must be Avisa's own client, never Autentica's ${AUTENTICA_PORTAL_CLIENT}`,
      });
    }
    if (
      env.AUTENTICA_ADMIN_CLIENT_ID !== undefined &&
      env.AUTENTICA_ADMIN_CLIENT_ID === env.AUTENTICA_CLIENT_ID
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTENTICA_ADMIN_CLIENT_ID'],
        message: 'must be a client of its own, not the login client AUTENTICA_CLIENT_ID',
      });
    }
    const contentDays = env.CONTENT_RETENTION_DAYS;
    // Only against a valid CONTENT_RETENTION_DAYS: an invalid one is reported on its own.
    if (
      Number.isInteger(contentDays) &&
      contentDays >= 1 &&
      contentDays <= 3650 &&
      env.CONFIDENTIAL_RETENTION_DAYS > contentDays
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['CONFIDENTIAL_RETENTION_DAYS'],
        message: `must not be more than CONTENT_RETENTION_DAYS (${String(env.CONTENT_RETENTION_DAYS)})`,
      });
    }
    if (
      env.CONTENT_ENCRYPTION_PREVIOUS_KEYS !== undefined &&
      env.CONTENT_ENCRYPTION_PREVIOUS_KEYS.length > 0 &&
      env.CONTENT_ENCRYPTION_KEY === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['CONTENT_ENCRYPTION_KEY'],
        message: 'is required with CONTENT_ENCRYPTION_PREVIOUS_KEYS',
      });
    }
    try {
      emailRateBudget({
        limitPerHour: env.EMAIL_RATE_LIMIT_PER_HOUR,
        safetyMargin: env.EMAIL_RATE_SAFETY_MARGIN,
        priorityReserve: env.EMAIL_RATE_PRIORITY_RESERVE,
      });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      ctx.addIssue({
        code: 'custom',
        path: ['EMAIL_RATE_LIMIT_PER_HOUR'],
        message: error.message,
      });
    }
    if (env.NODE_ENV !== 'production') return;
    // The session cookie is Secure, and the OIDC exchange carries the client secret; the
    // Institutions API calls carry the PDI credentials; the Admin API calls, Avisa's own.
    for (const name of [
      'FRONTEND_URL',
      'AUTENTICA_REDIRECT_URI',
      'AUTENTICA_ISSUER',
      'INSTITUTION_API_URL',
      'INSTITUTION_API_TOKEN_URL',
      'AUTENTICA_ADMIN_URL',
    ] as const) {
      const value = env[name];
      if (value !== undefined && !value.startsWith('https://') && !isLoopback(value)) {
        ctx.addIssue({ code: 'custom', path: [name], message: 'must be https in production' });
      }
    }
  });

export type Env = z.infer<typeof envSchema>;

/** Swagger UI is a public page: served in production only when asked for explicitly. */
export function apiDocsEnabled(env: Pick<Env, 'API_DOCS_ENABLED' | 'NODE_ENV'>): boolean {
  return env.API_DOCS_ENABLED ?? env.NODE_ENV !== 'production';
}

type RawEnv = Record<string, string | undefined>;

export class EnvValidationError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(
      [
        'Invalid environment configuration:',
        ...problems.map((problem) => `  - ${problem}`),
        'See .env.example for every variable and its meaning.',
      ].join('\n'),
    );
    this.name = 'EnvValidationError';
    this.problems = problems;
  }
}

/**
 * Validates a set of raw variables. Empty strings count as missing, so a blank
 * line such as `DATABASE_URL=` in .env is reported instead of silently accepted.
 * Throws EnvValidationError listing every problem at once.
 */
export function parseEnv(raw: RawEnv): Env {
  const input = Object.fromEntries(
    Object.entries(raw).filter(([, value]) => value !== undefined && value.trim() !== ''),
  );

  const result = envSchema.safeParse(input);
  if (result.success) {
    return result.data;
  }

  const problems = result.error.issues.map((issue) => {
    const name = issue.path.map(String).join('.') || '(root)';
    return name in input || issue.code === 'custom'
      ? `${name}: ${issue.message}`
      : `${name}: is required but missing`;
  });
  throw new EnvValidationError(problems);
}

/**
 * Reads process.env (and .env, if present) and validates it.
 * Variables already set in the environment win over the file.
 */
export function loadEnv(envFile = '.env'): Env {
  if (existsSync(envFile)) {
    process.loadEnvFile(envFile);
  }
  return parseEnv(process.env);
}

/**
 * For entry points: validate the configuration or stop the process with a readable
 * message on stderr and exit code 1, before anything else starts.
 */
export function loadEnvOrExit(): Env {
  try {
    return loadEnv();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}
