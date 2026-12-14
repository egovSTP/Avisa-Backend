/**
 * Seeds the two example templates (src/modules/templates/examples.ts) for one system, in
 * development and staging, until the admin API (T4.1) creates templates. Runs with the
 * API's configuration (DATABASE_URL, avisa_app). Refused in production.
 *
 *   npm run templates:seed -- <system>
 *
 * In the container image: node dist/cli/seed-templates.js <system>
 */
import { parseArgs } from 'node:util';
import winston from 'winston';
import { loadEnvOrExit } from '../config/env.js';
import { createPool } from '../db/pool.js';
import { createLogger } from '../logging/logger.js';
import { seedExampleTemplates } from '../modules/templates/examples.js';

function out(line = ''): void {
  process.stdout.write(`${line}\n`);
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const { positionals } = parseArgs({ allowPositionals: true });
const [systemName, ...rest] = positionals;
if (systemName === undefined || rest.length > 0) fail('Utilização: templates:seed <sistema>');

const env = loadEnvOrExit();
if (env.NODE_ENV === 'production') {
  fail('Os modelos de exemplo não se instalam em produção: crie-os pelo painel (T4.1).');
}
const logger = createLogger({
  level: 'error',
  service: 'avisa-cli',
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  transports: [new winston.transports.Console({ silent: true })],
});
const pool = createPool({ databaseUrl: env.DATABASE_URL, applicationName: 'avisa-cli', logger });

try {
  const { rows } = await pool.query<{ id: string }>('SELECT id FROM systems WHERE name = $1', [
    systemName,
  ]);
  const systemId = rows[0]?.id;
  if (systemId === undefined) fail(`Não existe nenhum sistema «${systemName}».`);
  const outcomes = await seedExampleTemplates(pool, systemId);
  for (const [key, outcome] of Object.entries(outcomes)) {
    out(
      outcome === 'created'
        ? `Modelo ${key} criado (versão 1).`
        : `Modelo ${key}: já existe neste sistema, ficou como estava.`,
    );
  }
} finally {
  await pool.end();
}
