/**
 * Replays failed deliveries the provider never took (T4.4, ADR 0008), e.g. after a Unitel
 * or SMTP outage that outlasted every retry. Without --execute it only shows what it
 * would do. Runs with the worker's configuration (DATABASE_URL, as avisa_app).
 *
 *   npm run deliveries:replay -- --since 2026-12-20T08:00Z --until 2026-12-20T10:00Z \
 *     --channel sms --error UNITEL_HTTP_503,UNITEL_CONNECT_TIMEOUT
 *   npm run deliveries:replay -- ... --execute --reason "Unitel outage INC-123"
 *
 * In the container image: node dist/cli/replay-deliveries.js ...
 * Prints ids, systems and error codes only: never recipients or content.
 */
import { userInfo } from 'node:os';
import { parseArgs } from 'node:util';
import winston from 'winston';
import { loadEnvOrExit } from '../config/env.js';
import { createPool } from '../db/pool.js';
import { createLogger } from '../logging/logger.js';
import { deliveryEventBus } from '../modules/deliveries/events.js';
import { deliveryMetrics } from '../modules/deliveries/metrics.js';
import { REPLAY_MAX, deliveryReplayer, type ReplayFilter } from '../modules/deliveries/replay.js';
import { deliveryStateMachine } from '../modules/deliveries/state-machine.js';
import { webhookRecorder } from '../modules/webhooks/recorder.js';
import { pgWebhookRepository } from '../modules/webhooks/repository.js';
import { createQueueRuntime } from '../queue/boss.js';
import { DELIVERY_QUEUES, type DeliveryChannel } from '../queue/delivery-queue.js';
import { pgBossWebhookQueue } from '../queue/webhook-queue.js';

const USAGE = `Utilização:
  deliveries:replay --since <data ISO> [--until <data ISO>] [--channel sms|email|inapp]
                    [--error CÓDIGO[,CÓDIGO]] [--system <nome>] [--limit N]
                    [--execute --reason "<motivo>"] [--operator <nome>]

Sem --execute, só mostra o que faria. --since e --until filtram pela data da falha.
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

function date(name: string, value: string | undefined, fallback?: Date): Date {
  if (value === undefined) {
    if (fallback !== undefined) return fallback;
    fail(`Falta --${name}.\n\n${USAGE}`);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) fail(`--${name}: data inválida (ex.: 2026-12-20T08:00Z).`);
  return parsed;
}

const { values } = parseArgs({
  options: {
    since: { type: 'string' },
    until: { type: 'string' },
    channel: { type: 'string' },
    error: { type: 'string' },
    system: { type: 'string' },
    limit: { type: 'string', default: '500' },
    execute: { type: 'boolean', default: false },
    reason: { type: 'string' },
    operator: { type: 'string' },
    help: { type: 'boolean', default: false },
  },
});
if (values.help) {
  out(USAGE);
  process.exit(0);
}
const since = date('since', values.since);
const until = date('until', values.until, new Date());
if (since >= until) fail('--since tem de ser anterior a --until.');
const channel = values.channel as DeliveryChannel | undefined;
if (channel !== undefined && !(channel in DELIVERY_QUEUES)) {
  fail('--channel: sms, email ou inapp.');
}
const limit = Number(values.limit);
if (!Number.isInteger(limit) || limit < 1 || limit > REPLAY_MAX) {
  fail(`--limit: um número inteiro entre 1 e ${String(REPLAY_MAX)}.`);
}
const errorCodes = values.error
  ?.split(',')
  .map((code) => code.trim())
  .filter((code) => code !== '');
const operator = (values.operator ?? userInfo().username).trim();
const reason = values.reason?.trim();
if (values.execute && (reason === undefined || reason.length < 5)) {
  fail('Com --execute, indique o motivo: --reason "Falha da Unitel, incidente INC-123".');
}

const env = loadEnvOrExit();
const logger = createLogger({
  level: 'info',
  service: 'avisa-cli',
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  transports: [new winston.transports.Console({ silent: true })],
});
const pool = createPool({ databaseUrl: env.DATABASE_URL, applicationName: 'avisa-cli', logger });
const queue = createQueueRuntime({
  databaseUrl: env.DATABASE_URL,
  applicationName: 'avisa-cli-queue',
  logger,
});

try {
  let systemId: string | undefined;
  if (values.system !== undefined) {
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM systems WHERE name = $1', [
      values.system,
    ]);
    systemId = rows[0]?.id;
    if (systemId === undefined) fail(`Sistema desconhecido: ${values.system}`);
  }
  const filter: ReplayFilter = {
    since,
    until,
    limit,
    ...(channel === undefined ? {} : { channel }),
    ...(errorCodes === undefined ? {} : { errorCodes }),
    ...(systemId === undefined ? {} : { systemId }),
  };
  const replayer = deliveryReplayer({
    pool,
    stateMachine: deliveryStateMachine({
      pool,
      events: deliveryEventBus(logger),
      metrics: deliveryMetrics(),
      logger,
      inTransaction: [webhookRecorder(pgWebhookRepository(), pgBossWebhookQueue(queue))],
    }),
    queue,
    logger,
  });

  const preview = await replayer.preview(filter);
  out(`Falhadas entre ${when(since)} e ${when(until)}:`);
  out(`  a reenviar: ${String(preview.eligible.length)}`);
  if (preview.beyondLimit > 0) {
    out(`  além do limite (--limit ${String(limit)}): ${String(preview.beyondLimit)}`);
  }
  const labels = {
    'provider-may-have-it': 'o fornecedor pode já ter a mensagem',
    'content-purged': 'conteúdo já purgado',
    'system-not-active': 'sistema não ativo',
    suppressed: 'endereço suprimido',
  } as const;
  for (const [key, count] of Object.entries(preview.excluded)) {
    out(`  excluídas (${labels[key as keyof typeof labels]}): ${String(count)}`);
  }
  const bySystem = new Map<string, number>();
  for (const c of preview.eligible) {
    const key = `${c.systemName} ${c.channel} ${c.lastError ?? '-'}`;
    bySystem.set(key, (bySystem.get(key) ?? 0) + 1);
  }
  for (const [key, count] of bySystem) out(`    ${String(count).padStart(5)}  ${key}`);

  if (!values.execute) {
    out();
    out('Nada foi alterado. Repita com --execute --reason "<motivo>" para reenviar.');
  } else if (preview.eligible.length > 0) {
    queue.start();
    const result = await replayer.replay(filter, { operator, reason: reason ?? '' });
    out();
    out(
      `Reenviadas: ${String(result.replayed)}. Ignoradas (mudaram entretanto): ${String(result.skipped)}.`,
    );
  }
} finally {
  await queue.stop().catch(() => undefined);
  await pool.end();
}
