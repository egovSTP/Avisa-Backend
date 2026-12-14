/**
 * Seeds the SMS Sender IDs listed in UNITEL_SENDERS (one Unitel account each), in
 * development and staging, until the admin API (T4.1) manages senders. With --system,
 * also assigns them to that system and makes the first its default if it has none.
 * Runs with the API's configuration (DATABASE_URL, avisa_app). Refused in production.
 *
 *   npm run senders:seed
 *   npm run senders:seed -- --system govpay
 *
 * In the container image: node dist/cli/seed-sms-senders.js [--system <name>]
 */
import { parseArgs } from 'node:util';
import winston from 'winston';
import { loadEnvOrExit } from '../config/env.js';
import { parseSenderIds } from '../config/unitel.js';
import { createPool } from '../db/pool.js';
import { createLogger } from '../logging/logger.js';
import { seedSmsSenders } from '../modules/senders/seed.js';

function out(line = ''): void {
  process.stdout.write(`${line}\n`);
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const usage = 'Utilização: senders:seed [--system <sistema>]';
let systemName: string | undefined;
try {
  const { values, positionals } = parseArgs({
    options: { system: { type: 'string' } },
    allowPositionals: true,
  });
  if (positionals.length > 0) fail(usage);
  systemName = values.system;
} catch {
  fail(usage);
}

const env = loadEnvOrExit();
if (env.NODE_ENV === 'production') {
  fail('Os remetentes SMS não se instalam assim em produção: registe-os pelo painel (T4.1).');
}
const names = parseSenderIds(process.env.UNITEL_SENDERS);
if (names.length === 0) {
  fail('UNITEL_SENDERS está vazio: indique os Sender IDs, separados por vírgulas (.env.example).');
}

const logger = createLogger({
  level: 'error',
  service: 'avisa-cli',
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  transports: [new winston.transports.Console({ silent: true })],
});
const pool = createPool({ databaseUrl: env.DATABASE_URL, applicationName: 'avisa-cli', logger });

try {
  let systemId: string | undefined;
  if (systemName !== undefined) {
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM systems WHERE name = $1', [
      systemName,
    ]);
    systemId = rows[0]?.id;
    if (systemId === undefined) fail(`Não existe nenhum sistema «${systemName}».`);
  }
  const result = await seedSmsSenders(pool, names, systemId);
  for (const [name, outcome] of Object.entries(result.senders)) {
    out(
      outcome === 'created'
        ? `Remetente SMS ${name} criado.`
        : `Remetente SMS ${name}: já existe, ficou como estava.`,
    );
  }
  if (systemName !== undefined) {
    const assigned = result.assigned ?? [];
    out(
      assigned.length > 0
        ? `Atribuídos ao sistema ${systemName}: ${assigned.join(', ')}.`
        : `O sistema ${systemName} já tinha todos estes remetentes.`,
    );
    out(`Remetente predefinido de ${systemName}: ${result.defaultSender ?? '(nenhum)'}.`);
  }
} finally {
  await pool.end();
}
