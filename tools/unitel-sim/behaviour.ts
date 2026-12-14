/**
 * How the simulator behaves: accept, refuse with a ResponseCode, answer with an HTTP error,
 * or time out. Set at start-up from SIM_* environment variables and changed at run time
 * through the admin endpoints (see app.ts).
 *
 * This is about the simulator, not about Unitel: it is not part of contract.ts.
 */
import { z } from 'zod';

const milliseconds = z.number().int().min(0).max(600_000);

export const behaviourSchema = z.strictObject({
  /**
   * ok: check the account and IP (below), then accept.
   * later: like ok, but answer 70001 (queued for later delivery), as Unitel does for a
   *   phone that cannot take the SMS at the time.
   * code: answer HTTP 200 with responseCode (a refusal, or any undocumented code).
   * error: answer with errorStatus.
   * timeout: never answer.
   */
  sendMode: z.enum(['ok', 'later', 'code', 'error', 'timeout']),
  /** ResponseCode returned in code mode. */
  responseCode: z.number().int(),
  /** HTTP status returned in error mode. */
  errorStatus: z.number().int().min(400).max(599),
  /** Timeout mode: how long the request hangs before the connection is dropped. */
  timeoutMs: milliseconds,
  /**
   * Timeout mode: whether the message was accepted anyway, as if Unitel sent it and only
   * the answer was lost. Use it to test that a retry does not send blindly.
   */
  acceptOnTimeout: z.boolean(),
  /**
   * ok mode: the accounts, ClientID -> TokenID. A token that does not match its ClientID
   * is refused with -2. Null: any account is accepted.
   */
  accounts: z.record(z.string(), z.string()).nullable(),
  /** ok mode: RemoteIP values allowed; any other is refused with -100. Null: any. */
  allowedIps: z.array(z.string()).nullable(),
});
export type Behaviour = z.infer<typeof behaviourSchema>;

/** Body of PATCH /admin/behaviour: any subset of the fields. */
export const behaviourPatchSchema = behaviourSchema.partial();

export const DEFAULT_BEHAVIOUR: Behaviour = {
  sendMode: 'ok',
  responseCode: -2,
  errorStatus: 503,
  timeoutMs: 30_000,
  acceptOnTimeout: false,
  accounts: null,
  allowedIps: null,
};

/** clientId:token,clientId:token */
const accountsFromEnv = z.string().transform((value, ctx) => {
  const accounts: Record<string, string> = {};
  for (const entry of value.split(',').map((item) => item.trim())) {
    if (entry === '') continue;
    const [clientId, token, ...rest] = entry.split(':');
    if (
      clientId === undefined ||
      clientId === '' ||
      token === undefined ||
      token === '' ||
      rest.length > 0
    ) {
      ctx.addIssue({ code: 'custom', message: 'must be clientId:token pairs, comma-separated' });
      return z.NEVER;
    }
    accounts[clientId] = token;
  }
  return accounts;
});

const envSchema = z.object({
  SIM_SEND_MODE: behaviourSchema.shape.sendMode.default(DEFAULT_BEHAVIOUR.sendMode),
  SIM_RESPONSE_CODE: z.coerce
    .number()
    .pipe(behaviourSchema.shape.responseCode)
    .default(DEFAULT_BEHAVIOUR.responseCode),
  SIM_ERROR_STATUS: z.coerce.number().pipe(behaviourSchema.shape.errorStatus).default(503),
  SIM_TIMEOUT_MS: z.coerce.number().pipe(milliseconds).default(DEFAULT_BEHAVIOUR.timeoutMs),
  SIM_ACCEPT_ON_TIMEOUT: z.stringbool().default(DEFAULT_BEHAVIOUR.acceptOnTimeout),
  SIM_ACCOUNTS: accountsFromEnv.optional(),
  SIM_ALLOWED_IPS: z
    .string()
    .transform((value) =>
      value
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item !== ''),
    )
    .optional(),
});

/** Reads SIM_* variables; empty values count as unset. Throws a readable error. */
export function behaviourFromEnv(raw: Record<string, string | undefined>): Behaviour {
  const input = Object.fromEntries(
    Object.entries(raw).filter(([key, value]) => key.startsWith('SIM_') && value?.trim()),
  );
  const result = envSchema.safeParse(input);
  if (!result.success) {
    const problems = result.error.issues.map(
      (issue) => `  - ${issue.path.map(String).join('.')}: ${issue.message}`,
    );
    throw new Error(['Invalid simulator configuration:', ...problems].join('\n'));
  }
  const env = result.data;
  return {
    sendMode: env.SIM_SEND_MODE,
    responseCode: env.SIM_RESPONSE_CODE,
    errorStatus: env.SIM_ERROR_STATUS,
    timeoutMs: env.SIM_TIMEOUT_MS,
    acceptOnTimeout: env.SIM_ACCEPT_ON_TIMEOUT,
    accounts: env.SIM_ACCOUNTS ?? null,
    allowedIps: env.SIM_ALLOWED_IPS ?? null,
  };
}
