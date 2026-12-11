/**
 * Issue, list and revoke system API keys from the command line, until the admin API
 * (T4.1) offers the same. Runs with the API's configuration (DATABASE_URL, avisa_app).
 *
 *   npm run api-keys -- issue <system> <label> [--expires 2027-12-31]
 *   npm run api-keys -- list <system>
 *   npm run api-keys -- revoke <prefix>
 *
 * In the container image: node dist/cli/api-keys.js <command> ...
 * The key is printed once, on issue; Avisa keeps only its hash.
 */
import { parseArgs } from 'node:util';
import winston from 'winston';
import { loadEnvOrExit } from '../config/env.js';
import { createPool } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { createLogger } from '../logging/logger.js';
import { pgApiKeyRepository, type ApiKeySummary } from '../modules/api-keys/repository.js';
import { apiKeyService } from '../modules/api-keys/service.js';

const USAGE = `Utilização:
  api-keys issue <sistema> <descrição> [--expires AAAA-MM-DD]
  api-keys list <sistema>
  api-keys revoke <prefixo>
`;

function out(line = ''): void {
  process.stdout.write(`${line}\n`);
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function day(date: Date | null): string {
  return date === null ? '-' : date.toISOString().slice(0, 10);
}

function state(key: ApiKeySummary, now: Date): string {
  if (key.revokedAt !== null) return 'revogada';
  if (key.expiresAt !== null && key.expiresAt <= now) return 'expirada';
  return 'ativa';
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { expires: { type: 'string' } },
});
const [command, ...args] = positionals;

if (command === undefined || !['issue', 'list', 'revoke'].includes(command)) fail(USAGE);

let expiresAt: Date | undefined;
if (values.expires !== undefined) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(values.expires)) fail('--expires: use AAAA-MM-DD.');
  expiresAt = new Date(`${values.expires}T00:00:00Z`);
  if (Number.isNaN(expiresAt.getTime())) fail('--expires: data inválida.');
}

const env = loadEnvOrExit();
const logger = createLogger({
  level: 'error',
  service: 'avisa-cli',
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  transports: [new winston.transports.Console({ silent: true })],
});
const pool = createPool({ databaseUrl: env.DATABASE_URL, applicationName: 'avisa-cli', logger });
const service = apiKeyService(pgApiKeyRepository(pool));

try {
  if (command === 'issue') {
    const [systemName, label] = args;
    if (systemName === undefined || label === undefined || args.length > 2) fail(USAGE);
    const issued = await service.issue({
      systemName,
      label,
      ...(expiresAt === undefined ? {} : { expiresAt }),
    });
    out(`Chave emitida para o sistema ${issued.systemName} (${issued.label}).`);
    out(
      `Prefixo: ${issued.prefix}   Válida até: ${day(issued.expiresAt) === '-' ? 'revogação' : day(issued.expiresAt)}`,
    );
    out();
    out(issued.key);
    out();
    out('Guarde-a já num cofre e entregue-a ao sistema por um canal seguro.');
    out('O Avisa guarda só o hash: esta chave não volta a ser mostrada.');
  } else if (command === 'list') {
    const [systemName] = args;
    if (systemName === undefined || args.length > 1) fail(USAGE);
    const now = new Date();
    const keys = await service.list(systemName);
    if (keys.length === 0) out(`O sistema ${systemName} não tem chaves.`);
    for (const key of keys) {
      out(
        [
          key.prefix,
          state(key, now).padEnd(8),
          `criada ${day(key.createdAt)}`,
          `expira ${day(key.expiresAt)}`,
          `último uso ${day(key.lastUsedAt)}`,
          key.label,
        ].join('  '),
      );
    }
  } else {
    const [prefix] = args;
    if (prefix === undefined || args.length > 1) fail(USAGE);
    await service.revoke(prefix);
    out(`Chave ${prefix} revogada. Os pedidos com ela passam a receber 401.`);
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
