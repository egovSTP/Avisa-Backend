/**
 * Smoke test for the local infrastructure: run `npm run infra:smoke` after `npm run infra:up`.
 *
 * 1. Connects to PostgreSQL as avisa_app and checks the role is the restricted one.
 * 2. Sends one email through Mailpit's SMTP port and finds it through Mailpit's API.
 * 3. Sends one SMS to the Unitel simulator and finds it among the accepted messages.
 *
 * Prints one line per service and exits with code 1 if any check fails.
 * Development only: reads infra/.env and talks to 127.0.0.1.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import nodemailer from 'nodemailer';
import pg from 'pg';
import { SEND_PATH, sendResponseSchema, type SendRequest } from '../tools/unitel-sim/contract.js';

const HOST = '127.0.0.1';
const ENV_FILE = fileURLToPath(new URL('../infra/.env', import.meta.url));

interface CheckResult {
  ok: boolean;
  detail: string;
}

function setting(name: string, fallback?: string): string {
  const value = process.env[name]?.trim() ?? '';
  if (value !== '') return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`${name} is not set in infra/.env`);
}

function port(name: string, fallback: number): number {
  return Number(setting(name, String(fallback)));
}

function describeError(error: unknown): string {
  if (error instanceof AggregateError && error.errors.length > 0) {
    return describeError(error.errors[0]);
  }
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? ` (${error.code})` : '';
    return `${error.message}${code}`;
  }
  return String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function checkPostgres(): Promise<CheckResult> {
  const database = setting('AVISA_DB_NAME', 'avisa');
  const client = new pg.Client({
    host: HOST,
    port: port('POSTGRES_PORT', 5432),
    user: 'avisa_app',
    password: setting('AVISA_APP_PASSWORD'),
    database,
    connectionTimeoutMillis: 5_000,
  });
  await client.connect();
  try {
    const { rows } = await client.query<{
      user: string;
      version: string;
      superuser: boolean;
      schema_owner: string;
    }>(
      `SELECT current_user AS user,
              current_setting('server_version') AS version,
              r.rolsuper AS superuser,
              (SELECT nspowner::regrole::text FROM pg_namespace WHERE nspname = 'public') AS schema_owner
         FROM pg_roles r
        WHERE r.rolname = current_user`,
    );
    const info = rows[0];
    if (info === undefined) return { ok: false, detail: 'could not read the role' };

    // The runtime role must not be able to change the schema.
    let canCreate: boolean;
    try {
      await client.query('BEGIN');
      await client.query('CREATE TABLE smoke_must_fail (id integer)');
      canCreate = true;
    } catch (error) {
      if ((error as { code?: string }).code !== '42501') throw error; // 42501: insufficient_privilege
      canCreate = false;
    } finally {
      await client.query('ROLLBACK');
    }

    const problems = [
      info.superuser ? 'avisa_app is a superuser' : '',
      canCreate ? 'avisa_app can create tables' : '',
      info.schema_owner !== 'avisa_migrator'
        ? `schema public is owned by ${info.schema_owner}, not avisa_migrator`
        : '',
    ].filter(Boolean);

    return {
      ok: problems.length === 0,
      detail:
        `connected as ${info.user} to "${database}" on PostgreSQL ${info.version}; ` +
        `superuser: ${info.superuser ? 'yes' : 'no'}; create table: ${canCreate ? 'allowed' : 'denied'}; ` +
        `schema public owned by ${info.schema_owner}` +
        (problems.length > 0 ? `. PROBLEM: ${problems.join(', ')}` : ''),
    };
  } finally {
    await client.end();
  }
}

async function checkMailpit(runId: string): Promise<CheckResult> {
  const smtpPort = port('MAILPIT_SMTP_PORT', 1025);
  const uiPort = port('MAILPIT_UI_PORT', 8025);
  const subject = `Avisa smoke test ${runId}`;

  const transport = nodemailer.createTransport({
    host: HOST,
    port: smtpPort,
    secure: false,
    requireTLS: true, // as the e-mail handler does
    tls: { rejectUnauthorized: false }, // Mailpit's certificate is self-signed
  });
  const info = await transport.sendMail({
    from: 'Avisa (local) <nao-responder@avisa.local>',
    to: 'cidadao@example.org',
    subject,
    text: 'Mensagem de teste da infraestrutura local do Avisa.',
  });

  // Mailpit stores the message asynchronously: look for it for a few seconds.
  const query = encodeURIComponent(`subject:"${subject}"`);
  for (let attempt = 0; attempt < 20; attempt++) {
    const res = await fetch(`http://${HOST}:${String(uiPort)}/api/v1/search?query=${query}`);
    if (!res.ok) return { ok: false, detail: `Mailpit API answered HTTP ${String(res.status)}` };
    const body = (await res.json()) as { messages?: { ID: string }[] };
    const found = body.messages?.[0];
    if (found !== undefined) {
      return {
        ok: true,
        detail:
          `email accepted by SMTP ${HOST}:${String(smtpPort)} (${info.response}) and stored; ` +
          `open http://localhost:${String(uiPort)}/view/${found.ID}`,
      };
    }
    await sleep(250);
  }
  return { ok: false, detail: 'SMTP accepted the email but Mailpit does not list it' };
}

async function checkUnitelSim(runId: string): Promise<CheckResult> {
  const baseUrl = `http://${HOST}:${String(port('UNITEL_SIM_PORT', 4010))}`;
  const serialNo = String(Date.now());
  const request: SendRequest = {
    OperationRequest: {
      RequestHeader: {
        User: { UserID: 'smoke' },
        RemoteHost: { RemoteIP: '127.0.0.1' },
        Autorization: {
          UserName: 'smoke',
          CanalCode: 'smoke',
          RolesName: 'smoke',
          Password: 'smoke',
        },
        Token: { TokenID: 'smoke' },
      },
      RequestBody: {
        SMSA2P: {
          SerialNo: serialNo,
          Msisdn: '2399900000',
          Txt: `Avisa smoke test ${runId}`,
          ClientID: 'smoke',
        },
      },
    },
  };

  const res = await fetch(`${baseUrl}${SEND_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) {
    return {
      ok: false,
      detail: `send answered HTTP ${String(res.status)}: ${await res.text()} (is SIM_SEND_MODE=ok?)`,
    };
  }
  const [reply] = sendResponseSchema.parse(await res.json());
  const code = reply?.ResponseHeader.ResponseCode;
  if (code !== 1) {
    return {
      ok: false,
      detail: `send answered ResponseCode ${String(code)} (are SIM_ACCOUNTS or SIM_ALLOWED_IPS set?)`,
    };
  }

  const messages = (await (await fetch(`${baseUrl}/admin/messages`)).json()) as {
    serialNo: string;
  }[];
  if (!messages.some((message) => message.serialNo === serialNo)) {
    return { ok: false, detail: `SMS ${serialNo} accepted but not listed in /admin/messages` };
  }
  return { ok: true, detail: `SMS ${serialNo} accepted (ResponseCode 1) and listed` };
}

async function main(): Promise<void> {
  if (!existsSync(ENV_FILE)) {
    process.stderr.write('infra/.env not found: cp infra/.env.example infra/.env\n');
    process.exit(1);
  }
  process.loadEnvFile(ENV_FILE);

  const runId = randomUUID().slice(0, 8);
  process.stdout.write(`Avisa local infrastructure smoke test (run ${runId})\n\n`);

  const checks: [string, () => Promise<CheckResult>][] = [
    ['PostgreSQL', checkPostgres],
    ['Mailpit', () => checkMailpit(runId)],
    ['Unitel sim', () => checkUnitelSim(runId)],
  ];

  let failures = 0;
  for (const [name, check] of checks) {
    let result: CheckResult;
    try {
      result = await check();
    } catch (error) {
      result = { ok: false, detail: describeError(error) };
    }
    if (!result.ok) failures++;
    process.stdout.write(
      `${name.padEnd(12)}${(result.ok ? 'ok' : 'FAIL').padEnd(6)}${result.detail}\n`,
    );
  }

  process.stdout.write(
    failures === 0
      ? '\nAll checks passed.\n'
      : `\n${String(failures)} check(s) failed. Is the infrastructure up? npm run infra:up\n`,
  );
  process.exitCode = failures === 0 ? 0 : 1;
}

await main();
