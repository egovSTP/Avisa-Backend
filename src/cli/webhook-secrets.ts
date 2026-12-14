/**
 * Issue, rotate, list and revoke webhook signing secrets from the command line, until the
 * admin API (T4.1) offers the same. Runs with the worker's configuration (DATABASE_URL,
 * avisa_app, and WEBHOOK_SECRETS_KEY to encrypt the secrets).
 *
 *   npm run webhook-secrets -- issue <system>
 *   npm run webhook-secrets -- rotate <system> [--grace-hours 24]
 *   npm run webhook-secrets -- list <system>
 *   npm run webhook-secrets -- revoke <prefix>
 *
 * In the container image: node dist/cli/webhook-secrets.js <command> ...
 * The secret is printed once; Avisa keeps it encrypted and never shows it again.
 */
import { parseArgs } from 'node:util';
import winston from 'winston';
import { loadEnvOrExit } from '../config/env.js';
import { createPool } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { createLogger } from '../logging/logger.js';
import { parseMasterKey } from '../modules/webhooks/secrets.js';
import {
  webhookSecretService,
  type IssuedWebhookSecret,
  type WebhookSecretSummary,
} from '../modules/webhooks/secret-service.js';

const USAGE = `Utilização:
  webhook-secrets issue <sistema>
  webhook-secrets rotate <sistema> [--grace-hours 24]
  webhook-secrets list <sistema>
  webhook-secrets revoke <prefixo>
`;

const DEFAULT_GRACE_HOURS = 24;

function out(line = ''): void {
  process.stdout.write(`${line}\n`);
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function when(date: Date | null): string {
  return date === null ? '-' : `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function state(secret: WebhookSecretSummary, now: Date): string {
  if (secret.expiresAt === null) return 'atual';
  return secret.expiresAt > now ? 'a terminar' : 'expirado';
}

function printIssued(issued: IssuedWebhookSecret): void {
  out(`Segredo de webhook emitido para o sistema ${issued.systemName}.`);
  out(`Prefixo: ${issued.prefix}`);
  out();
  out(issued.secret);
  out();
  out('Guarde-o já num cofre e entregue-o ao sistema por um canal seguro.');
  out('O Avisa guarda-o cifrado e não o volta a mostrar.');
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { 'grace-hours': { type: 'string' } },
});
const [command, ...args] = positionals;

if (command === undefined || !['issue', 'rotate', 'list', 'revoke'].includes(command)) fail(USAGE);

let graceHours = DEFAULT_GRACE_HOURS;
if (values['grace-hours'] !== undefined) {
  if (command !== 'rotate') fail('--grace-hours: só se usa com rotate.');
  if (!/^\d+$/.test(values['grace-hours'])) fail('--grace-hours: indique um número de horas.');
  graceHours = Number(values['grace-hours']);
}

const env = loadEnvOrExit();
const logger = createLogger({
  level: 'error',
  service: 'avisa-cli',
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  transports: [new winston.transports.Console({ silent: true })],
});
const pool = createPool({ databaseUrl: env.DATABASE_URL, applicationName: 'avisa-cli', logger });
const service = webhookSecretService(
  pool,
  env.WEBHOOK_SECRETS_KEY === undefined ? undefined : parseMasterKey(env.WEBHOOK_SECRETS_KEY),
);

try {
  if (command === 'issue' || command === 'rotate') {
    const [systemName] = args;
    if (systemName === undefined || args.length > 1) fail(USAGE);
    const issued =
      command === 'issue'
        ? await service.issue(systemName)
        : await service.rotate(systemName, graceHours);
    printIssued(issued);
    if (command === 'rotate') {
      out(
        graceHours === 0
          ? 'O segredo anterior deixou de assinar.'
          : `O segredo anterior continua a assinar durante ${String(graceHours)} h: atualize o sistema antes disso.`,
      );
    }
  } else if (command === 'list') {
    const [systemName] = args;
    if (systemName === undefined || args.length > 1) fail(USAGE);
    const now = new Date();
    const secrets = await service.list(systemName);
    if (secrets.length === 0) out(`O sistema ${systemName} não tem segredos de webhook.`);
    for (const secret of secrets) {
      out(
        [
          secret.prefix,
          state(secret, now).padEnd(10),
          `criado ${when(secret.createdAt)}`,
          `expira ${when(secret.expiresAt)}`,
        ].join('  '),
      );
    }
  } else {
    const [prefix] = args;
    if (prefix === undefined || args.length > 1) fail(USAGE);
    await service.revoke(prefix);
    out(`Segredo ${prefix} revogado: deixou de assinar os webhooks.`);
  }
} catch (error) {
  if (error instanceof AppError) {
    const details = 'errors' in error && Array.isArray(error.errors) ? error.errors : [];
    fail(
      [
        error.detail ?? error.title,
        ...details.map((e: { detail: string }) => `  ${e.detail}`),
      ].join('\n'),
    );
  }
  throw error;
} finally {
  await pool.end();
}
