import { existsSync } from 'node:fs';
import { z } from 'zod';

/**
 * Environment configuration, validated once at start-up.
 *
 * Every variable is documented in .env.example. Add new variables in both places.
 * Values are never echoed back in error messages: some of them hold credentials.
 */
const envSchema = z.object({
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
    .default(3000),
  LOG_LEVEL: z
    .enum(['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly'], {
      error: 'must be one of: error, warn, info, http, verbose, debug, silly',
    })
    .default('info'),
  DATABASE_URL: z
    .string({ error: 'is required' })
    .regex(/^postgres(ql)?:\/\/\S+$/, 'must be a PostgreSQL connection URL (postgresql://...)'),
});

export type Env = z.infer<typeof envSchema>;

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
    return name in input ? `${name}: ${issue.message}` : `${name}: is required but missing`;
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
