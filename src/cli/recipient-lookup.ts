/**
 * Answers "what did Avisa send to this number (or address)?" for a data subject request
 * (T4.3, docs/data-protection.md): every notification to the recipient, before and after
 * the retention purge, with the system, the date and how each channel went. Never the
 * content. Runs with the worker's configuration (DATABASE_URL, and RECIPIENT_HASH_KEY to
 * find notifications already purged).
 *
 *   npm run recipients:lookup -- --phone "991 2345"
 *   npm run recipients:lookup -- --email joana.silva@example.org
 *
 * In the container image: node dist/cli/recipient-lookup.js --phone ...
 * The recipient is printed masked; nothing is logged.
 */
import { parseArgs } from 'node:util';
import winston from 'winston';
import { loadEnvOrExit } from '../config/env.js';
import { createPool } from '../db/pool.js';
import { createLogger } from '../logging/logger.js';
import { maskEmail, maskPhone } from '../logging/redact.js';
import { findNotificationsTo } from '../modules/retention/lookup.js';
import {
  normalizeRecipient,
  parseRecipientHashKey,
  type RecipientKind,
} from '../modules/retention/recipient-hash.js';

const USAGE = `Utilização:
  recipients:lookup --phone <número>
  recipients:lookup --email <endereço>
`;

function out(line = ''): void {
  process.stdout.write(`${line}\n`);
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function when(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

const { values } = parseArgs({
  options: { phone: { type: 'string' }, email: { type: 'string' } },
});
if ((values.phone === undefined) === (values.email === undefined)) fail(USAGE);
const kind: RecipientKind = values.phone === undefined ? 'email' : 'phone';
const recipient = normalizeRecipient(kind, values.phone ?? values.email ?? '');
if (recipient === null) {
  fail(
    kind === 'phone'
      ? 'Número inválido: indique um número móvel de São Tomé e Príncipe.'
      : 'Endereço de e-mail inválido.',
  );
}
const masked = kind === 'phone' ? maskPhone(recipient) : maskEmail(recipient);

const env = loadEnvOrExit();
const logger = createLogger({
  level: 'error',
  service: 'avisa-cli',
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  transports: [new winston.transports.Console({ silent: true })],
});
const pool = createPool({ databaseUrl: env.DATABASE_URL, applicationName: 'avisa-cli', logger });
const key =
  env.RECIPIENT_HASH_KEY === undefined ? null : parseRecipientHashKey(env.RECIPIENT_HASH_KEY);

try {
  const found = await findNotificationsTo(pool, key, kind, recipient);
  if (key === null) {
    out(
      'Aviso: RECIPIENT_HASH_KEY não está definida; só aparecem notificações ainda não purgadas.',
    );
  }
  if (found.length === 0) {
    out(`Nenhuma notificação para ${masked}.`);
  } else {
    out(`${String(found.length)} notificação(ões) para ${masked}:`);
    for (const n of found) {
      out(
        [
          when(n.createdAt),
          n.systemName,
          n.institutionId,
          n.deliveries.map((d) => `${d.channel}:${d.status}`).join(',') || '-',
          n.purgedAt === null ? 'conteúdo guardado' : `purgada ${when(n.purgedAt)}`,
          n.id,
        ].join('  '),
      );
    }
  }
} finally {
  await pool.end();
}
