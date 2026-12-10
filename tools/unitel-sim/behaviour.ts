/**
 * How the simulator behaves: answer normally, fail, or time out, and what delivery
 * report to give afterwards. Set at start-up from SIM_* environment variables and
 * changed at run time through the admin endpoints (see app.ts).
 *
 * This is about the simulator, not about Unitel: it is not part of contract.ts.
 */
import { z } from 'zod';

const milliseconds = z.number().int().min(0).max(600_000);

export const behaviourSchema = z.strictObject({
  /** ok: accept the SMS. error: answer with errorStatus. timeout: never answer. */
  sendMode: z.enum(['ok', 'error', 'timeout']),
  /** HTTP status returned in error mode. */
  errorStatus: z.number().int().min(400).max(599),
  /** Timeout mode: how long the request hangs before the connection is dropped. */
  timeoutMs: milliseconds,
  /**
   * Timeout mode: whether the message was accepted anyway, as if the provider sent it
   * and only the answer was lost. Use it to test that a retry never sends twice.
   */
  acceptOnTimeout: z.boolean(),
  /** Delivery report for accepted messages; none: the status stays accepted. */
  outcome: z.enum(['delivered', 'failed', 'none']),
  /** How long after acceptance the delivery report arrives. */
  deliveryDelayMs: milliseconds,
});
export type Behaviour = z.infer<typeof behaviourSchema>;

/** Body of PATCH /admin/behaviour: any subset of the fields. */
export const behaviourPatchSchema = behaviourSchema.partial();

export const DEFAULT_BEHAVIOUR: Behaviour = {
  sendMode: 'ok',
  errorStatus: 503,
  timeoutMs: 30_000,
  acceptOnTimeout: false,
  outcome: 'delivered',
  deliveryDelayMs: 2_000,
};

const envSchema = z.object({
  SIM_SEND_MODE: behaviourSchema.shape.sendMode.default(DEFAULT_BEHAVIOUR.sendMode),
  SIM_ERROR_STATUS: z.coerce.number().pipe(behaviourSchema.shape.errorStatus).default(503),
  SIM_TIMEOUT_MS: z.coerce.number().pipe(milliseconds).default(DEFAULT_BEHAVIOUR.timeoutMs),
  SIM_ACCEPT_ON_TIMEOUT: z.stringbool().default(DEFAULT_BEHAVIOUR.acceptOnTimeout),
  SIM_DELIVERY_OUTCOME: behaviourSchema.shape.outcome.default(DEFAULT_BEHAVIOUR.outcome),
  SIM_DELIVERY_DELAY_MS: z.coerce
    .number()
    .pipe(milliseconds)
    .default(DEFAULT_BEHAVIOUR.deliveryDelayMs),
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
    errorStatus: env.SIM_ERROR_STATUS,
    timeoutMs: env.SIM_TIMEOUT_MS,
    acceptOnTimeout: env.SIM_ACCEPT_ON_TIMEOUT,
    outcome: env.SIM_DELIVERY_OUTCOME,
    deliveryDelayMs: env.SIM_DELIVERY_DELAY_MS,
  };
}
