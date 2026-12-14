import { isIP } from 'node:net';
import { z } from 'zod';
import { EnvValidationError } from './env.js';

/**
 * Unitel A2P SMS configuration (T2.1), read by the worker and scripts/send-test-sms.ts.
 * The API never reads it. Documented in .env.example; the API itself in
 * docs/providers/unitel/.
 *
 * Unitel opens one account per Sender ID: the account's ClientID and TokenID pick the
 * Sender ID shown on the phone, so the request carries no sender field. The user name,
 * channel code, role and password are shared by all of Avisa's accounts.
 *
 *   UNITEL_SENDERS=GOV.ST,IMPOSTOS
 *   UNITEL_SENDER_GOV_ST_CLIENT_ID=...   UNITEL_SENDER_GOV_ST_TOKEN=...
 *   UNITEL_SENDER_IMPOSTOS_CLIENT_ID=... UNITEL_SENDER_IMPOSTOS_TOKEN=...
 *
 * Secrets (password, tokens) come from the environment (the vault in production) and are
 * never logged or echoed in an error message (CLAUDE.md, rule 7).
 */

export interface UnitelCredentials {
  userId: string;
  userName: string;
  canalCode: string;
  rolesName: string;
  password: string;
  /** Avisa's egress IP as registered with Unitel (RemoteHost.RemoteIP). */
  remoteIp: string;
}

export interface UnitelAccount {
  /** The Sender ID, as in sms_senders.name. */
  senderId: string;
  clientId: string;
  token: string;
}

export interface UnitelConfig {
  /** e.g. http://esb.uniteltmais.cv:80/smsa2pEmpresarial, without a trailing slash. */
  baseUrl: string;
  connectTimeoutMs: number;
  /** For the whole call, connection included. Well under the old gateway's 10 s. */
  timeoutMs: number;
  /**
   * Digits put before every SerialNo (default 1), to keep environments that share a
   * Unitel account apart. Never starts with 0, so a SerialNo read as a number keeps all
   * its digits; at most 15 digits in all, exact even as a JSON (double) number.
   */
  serialPrefix: string;
  credentials: UnitelCredentials;
  /** By Sender ID. */
  accounts: ReadonlyMap<string, UnitelAccount>;
}

/** Zero-padded width of the delivery's serial inside a SerialNo. */
export const SERIAL_WIDTH = 12;

/** GOV.ST -> GOV_ST: the part of the variable names that identifies a Sender ID. */
export function senderEnvKey(senderId: string): string {
  return senderId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * The Sender IDs listed in UNITEL_SENDERS (comma-separated, blanks dropped). Also read by
 * the sender seed (src/cli/seed-sms-senders.ts), which needs no Unitel credentials.
 */
export function parseSenderIds(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

const required = z.string({ error: 'is required' }).trim().min(1, 'is required');

const milliseconds = (min: number, max: number, fallback: number) => {
  const message = `must be a whole number of milliseconds between ${String(min)} and ${String(max)}`;
  return z.coerce
    .number({ error: message })
    .int(message)
    .min(min, message)
    .max(max, message)
    .default(fallback);
};

const baseSchema = z
  .object({
    UNITEL_BASE_URL: z
      .url({ protocol: /^https?$/, error: 'must be an http(s) URL' })
      .transform((url) => url.replace(/\/+$/, '')),
    UNITEL_USER_ID: required,
    UNITEL_USER_NAME: required,
    UNITEL_CANAL_CODE: required,
    UNITEL_ROLES_NAME: required,
    UNITEL_PASSWORD: required,
    UNITEL_REMOTE_IP: z.string({ error: 'is required' }).refine((ip) => isIP(ip) !== 0, {
      error: 'must be an IP address',
    }),
    UNITEL_SENDERS: z
      .string({ error: 'is required' })
      .transform(parseSenderIds)
      .refine((senders) => senders.length > 0, { error: 'must list at least one Sender ID' }),
    UNITEL_CONNECT_TIMEOUT_MS: milliseconds(100, 5_000, 2_000),
    UNITEL_TIMEOUT_MS: milliseconds(500, 8_000, 5_000),
    UNITEL_SERIAL_PREFIX: z
      .string()
      .regex(/^[1-9]\d{0,2}$/, 'must be 1 to 3 digits, not starting with 0')
      .default('1'),
  })
  .refine((env) => env.UNITEL_CONNECT_TIMEOUT_MS < env.UNITEL_TIMEOUT_MS, {
    path: ['UNITEL_CONNECT_TIMEOUT_MS'],
    error: 'must be shorter than UNITEL_TIMEOUT_MS',
  });

/**
 * Null when UNITEL_BASE_URL is not set (no real SMS handler). Otherwise the complete
 * configuration, or EnvValidationError listing every problem (names only, never values).
 * Empty values count as missing.
 */
export function parseUnitelConfig(raw: Record<string, string | undefined>): UnitelConfig | null {
  const input = Object.fromEntries(
    Object.entries(raw).filter(
      ([key, value]) => key.startsWith('UNITEL_') && value !== undefined && value.trim() !== '',
    ),
  );
  if (input.UNITEL_BASE_URL === undefined) return null;

  const problems: string[] = [];
  const result = baseSchema.safeParse(input);
  if (!result.success) {
    for (const issue of result.error.issues) {
      const name = issue.path.map(String).join('.') || '(root)';
      problems.push(
        name in input ? `${name}: ${issue.message}` : `${name}: is required but missing`,
      );
    }
  }

  const accounts = new Map<string, UnitelAccount>();
  const keys = new Map<string, string>();
  // From the raw value, so that their problems are listed even when others are found.
  const senders = parseSenderIds(input.UNITEL_SENDERS);
  for (const senderId of senders) {
    const key = senderEnvKey(senderId);
    if (key === '') {
      problems.push(`UNITEL_SENDERS: "${senderId}" has no letters or digits`);
      continue;
    }
    const clash = keys.get(key);
    if (clash !== undefined) {
      problems.push(`UNITEL_SENDERS: ${clash} and ${senderId} share the variable prefix ${key}`);
      continue;
    }
    keys.set(key, senderId);
    const clientIdName = `UNITEL_SENDER_${key}_CLIENT_ID`;
    const tokenName = `UNITEL_SENDER_${key}_TOKEN`;
    const clientId = input[clientIdName]?.trim();
    const token = input[tokenName]?.trim();
    if (clientId === undefined) problems.push(`${clientIdName}: is required but missing`);
    if (token === undefined) problems.push(`${tokenName}: is required but missing`);
    if (clientId !== undefined && token !== undefined) {
      accounts.set(senderId, { senderId, clientId, token });
    }
  }

  if (problems.length > 0 || !result.success) throw new EnvValidationError(problems);
  const env = result.data;
  return {
    baseUrl: env.UNITEL_BASE_URL,
    connectTimeoutMs: env.UNITEL_CONNECT_TIMEOUT_MS,
    timeoutMs: env.UNITEL_TIMEOUT_MS,
    serialPrefix: env.UNITEL_SERIAL_PREFIX,
    credentials: {
      userId: env.UNITEL_USER_ID,
      userName: env.UNITEL_USER_NAME,
      canalCode: env.UNITEL_CANAL_CODE,
      rolesName: env.UNITEL_ROLES_NAME,
      password: env.UNITEL_PASSWORD,
      remoteIp: env.UNITEL_REMOTE_IP,
    },
    accounts,
  };
}

/** The SerialNo for a delivery's serial: prefix + serial zero-padded to SERIAL_WIDTH. */
export function serialNo(config: Pick<UnitelConfig, 'serialPrefix'>, serial: string): string {
  if (!/^\d+$/.test(serial) || serial.length > SERIAL_WIDTH) {
    throw new Error(`delivery serial out of range for a Unitel SerialNo: ${serial}`);
  }
  return `${config.serialPrefix}${serial.padStart(SERIAL_WIDTH, '0')}`;
}
