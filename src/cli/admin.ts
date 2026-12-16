/**
 * Bootstraps Avisa from the command line before anyone can use the dashboard: the first
 * institutions sync, the first system and its senders. Every write goes through the same
 * services as the admin API and leaves an admin_audit_log row (actor cli:<os user>).
 * Runs with the API's configuration (DATABASE_URL, avisa_app; the Institutions API
 * credentials for institutions sync).
 *
 *   npm run admin -- institutions sync
 *   npm run admin -- institutions list [--search <texto>]
 *   npm run admin -- system create <nome> --display-name <nome> --institution <id>
 *   npm run admin -- system show <nome>
 *   npm run admin -- sms-sender add <nome>
 *   npm run admin -- sms-sender assign <remetente> <sistema> [--default]
 *   npm run admin -- email-sender add <endereço> --credential-ref <ref> [--display-name <nome>]
 *   npm run admin -- email-sender default <endereço>
 *   npm run admin -- email-sender override <sistema> <endereço|none>
 *
 * In the container image: node dist/cli/admin.js <command> ...
 * API keys and webhook secrets keep their own commands (npm run api-keys, webhook-secrets).
 */
import { userInfo } from 'node:os';
import { parseArgs } from 'node:util';
import winston from 'winston';
import { loadEnvOrExit } from '../config/env.js';
import { createPool } from '../db/pool.js';
import { AppError } from '../http/errors.js';
import { createLogger } from '../logging/logger.js';
import { ALL_INSTITUTIONS, type AdminActor } from '../modules/admin/access.js';
import {
  institutionApiClient,
  institutionApiConfigFromEnv,
} from '../modules/institutions/client.js';
import { listInstitutions } from '../modules/institutions/repository.js';
import { institutionSync } from '../modules/institutions/sync.js';
import { senderAdminService } from '../modules/senders/admin.js';
import type { SystemRecord } from '../modules/systems/repository.js';
import { systemService } from '../modules/systems/service.js';
import { parseMasterKey } from '../modules/webhooks/secrets.js';
import { webhookSecretService } from '../modules/webhooks/secret-service.js';

const USAGE = `Utilização:
  admin institutions sync
  admin institutions list [--search <texto>]
  admin system create <nome> --display-name <nome> --institution <id>
  admin system show <nome>
  admin sms-sender add <nome>
  admin sms-sender assign <remetente> <sistema> [--default]
  admin email-sender add <endereço> --credential-ref <ref> [--display-name <nome>]
  admin email-sender default <endereço>
  admin email-sender override <sistema> <endereço|none>
`;

function out(line = ''): void {
  process.stdout.write(`${line}\n`);
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

let parsed: ReturnType<typeof parse>;
function parse() {
  return parseArgs({
    allowPositionals: true,
    options: {
      'display-name': { type: 'string' },
      institution: { type: 'string' },
      'credential-ref': { type: 'string' },
      search: { type: 'string' },
      default: { type: 'boolean' },
    },
  });
}
try {
  parsed = parse();
} catch {
  fail(USAGE);
}
const { positionals, values } = parsed;
const [group, command, ...args] = positionals;
const commands: Record<string, string[]> = {
  institutions: ['sync', 'list'],
  system: ['create', 'show'],
  'sms-sender': ['add', 'assign'],
  'email-sender': ['add', 'default', 'override'],
};
if (group === undefined || command === undefined || !commands[group]?.includes(command)) {
  fail(USAGE);
}

/** Checks there are exactly n positional arguments and returns them. */
function take(n: 0): [];
function take(n: 1): [string];
function take(n: 2): [string, string];
function take(n: number): string[] {
  if (args.length !== n) fail(USAGE);
  return args;
}

function required(name: 'display-name' | 'institution' | 'credential-ref'): string {
  const value = values[name];
  if (value === undefined || value.trim() === '') fail(`--${name}: é obrigatório.\n\n${USAGE}`);
  return value.trim();
}

function printSystem(system: SystemRecord): void {
  out(`${system.name} (${system.displayName}): ${system.status}`);
  out(`  id: ${system.id}`);
  out(`  instituição: ${system.institution.name} (${system.institution.id})`);
  const sms = system.smsSenders.map((s) =>
    s.id === system.defaultSmsSender?.id ? `${s.name}*` : s.name,
  );
  out(`  remetentes SMS: ${sms.length === 0 ? '-' : sms.join(', ')}`);
  const effective = system.effectiveEmailSender;
  out(
    `  remetente de e-mail: ${effective === null ? '-' : `${effective.address} (${effective.source})`}`,
  );
}

const env = loadEnvOrExit();
const logger = createLogger({
  level: 'error',
  service: 'avisa-cli',
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  transports: [new winston.transports.Console({ silent: true })],
});
const pool = createPool({ databaseUrl: env.DATABASE_URL, applicationName: 'avisa-cli', logger });

const actor: AdminActor = {
  sub: `cli:${userInfo().username}`,
  profile: 'cli',
  institutionId: null,
  email: null,
  name: null,
  requestId: null,
};
const systems = systemService({
  pool,
  webhookSecrets: webhookSecretService(
    pool,
    env.WEBHOOK_SECRETS_KEY === undefined ? undefined : parseMasterKey(env.WEBHOOK_SECRETS_KEY),
  ),
});
const senders = senderAdminService({ pool, allowedDomains: env.EMAIL_SENDER_ALLOWED_DOMAINS });

async function emailSenderId(address: string): Promise<string> {
  const sender = await senders.findEmailSenderByAddress(address);
  if (sender === null) fail(`Não existe nenhum remetente de e-mail «${address}».`);
  return sender.id;
}

async function smsSenderId(name: string): Promise<string> {
  const sender = await senders.findSmsSenderByName(name);
  if (sender === null) fail(`Não existe nenhum remetente SMS «${name}».`);
  return sender.id;
}

try {
  if (group === 'institutions' && command === 'sync') {
    take(0);
    const config = institutionApiConfigFromEnv(env);
    if (config === null) {
      fail('Indique INSTITUTION_API_KEY, PDI_CONSUMER_KEY e PDI_CONSUMER_SECRET (.env.example).');
    }
    const sync = institutionSync({ pool, source: institutionApiClient(config), logger });
    const result = await sync.run(actor);
    out(
      `Instituições: ${String(result.listed)} na API; ${String(result.inserted)} novas, ` +
        `${String(result.updated)} atualizadas, ${String(result.deactivated)} desativadas, ` +
        `${String(result.unchanged)} sem alterações.`,
    );
  } else if (group === 'institutions') {
    take(0);
    const rows = await listInstitutions(pool, ALL_INSTITUTIONS, { search: values.search });
    if (rows.length === 0) out('Nenhuma instituição: corra primeiro «institutions sync».');
    for (const row of rows) out(`${row.id}  ${row.status.padEnd(8)}  ${row.name}`);
  } else if (group === 'system' && command === 'create') {
    const [name] = take(1);
    printSystem(
      await systems.create(actor, {
        name,
        displayName: required('display-name'),
        institutionId: required('institution'),
      }),
    );
  } else if (group === 'system') {
    const [name] = take(1);
    printSystem(await systems.findByName(name));
  } else if (group === 'sms-sender' && command === 'add') {
    const [name] = take(1);
    const sender = await senders.createSmsSender(actor, { name });
    out(`Remetente SMS ${sender.name} criado (${sender.id}).`);
  } else if (group === 'sms-sender') {
    const [senderName, systemName] = take(2);
    const system = await systems.findByName(systemName);
    const updated = await systems.assignSmsSender(
      actor,
      system.id,
      await smsSenderId(senderName),
      values.default === true,
    );
    printSystem(updated);
  } else if (command === 'add') {
    const [address] = take(1);
    const sender = await senders.createEmailSender(actor, {
      address,
      displayName: values['display-name'] ?? null,
      credentialRef: required('credential-ref'),
    });
    out(`Remetente de e-mail ${sender.address} criado (${sender.id}).`);
  } else if (command === 'default') {
    const [address] = take(1);
    const sender = await senders.setDefaultEmailSender(actor, await emailSenderId(address));
    out(`O remetente de e-mail do Avisa passa a ser ${sender.address}.`);
  } else {
    const [systemName, address] = take(2);
    const system = await systems.findByName(systemName);
    const override = address === 'none' ? null : await emailSenderId(address);
    printSystem(await systems.update(actor, system.id, { emailSenderOverrideId: override }));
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
