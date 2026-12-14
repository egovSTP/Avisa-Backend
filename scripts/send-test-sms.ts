/**
 * Sends ONE real SMS through Unitel, to check the credentials, the IP allowlist and the
 * Sender ID from the staging environment. Staging only: it bypasses the API, the queue
 * and the database, and every message it sends is billed.
 *
 *   npm run sms:test -- --staging +2399912345 [--sender GOV.ST] [--serial 9...]
 *
 * Reads the UNITEL_* variables (src/config/unitel.ts) from the environment or .env.
 * Prints Unitel's answer and how Avisa would map it; exits 0 only if Unitel accepted the
 * SMS. The number is printed masked; the text, the password and the token never.
 *
 * SerialNo: 9 followed by the current time in milliseconds (14 digits), so it never
 * matches a delivery's SerialNo (13 digits with UNITEL_SERIAL_PREFIX 1). Do not use a
 * prefix starting with 9 in an environment where this script is used.
 */
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createUnitelClient } from '../src/channels/sms/unitel-client.js';
import { mapUnitelResult } from '../src/channels/sms/unitel-handler.js';
import { smsParts } from '../src/channels/sms/gsm7.js';
import { EnvValidationError } from '../src/config/env.js';
import { parseUnitelConfig } from '../src/config/unitel.js';
import { maskPhone } from '../src/logging/redact.js';
import { normalizeStpPhone } from '../src/modules/notifications/phone.js';

const USAGE =
  'Usage: npm run sms:test -- --staging <phone> [--sender <Sender ID>] [--serial <digits>]';

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    staging: { type: 'boolean', default: false },
    sender: { type: 'string' },
    serial: { type: 'string' },
  },
});

if (!values.staging) {
  fail(`Refused: this sends a real, billed SMS. Run it in staging only, with --staging.\n${USAGE}`);
}
if (process.env.NODE_ENV === 'test') fail('Refused: NODE_ENV=test.');
const [phoneArg, ...extra] = positionals;
if (phoneArg === undefined || extra.length > 0) fail(USAGE);

const phone = normalizeStpPhone(phoneArg);
if (!phone.ok) fail(`Not a São Tomé and Príncipe mobile number (${phone.problem}).`);

if (existsSync('.env')) process.loadEnvFile('.env');
let config;
try {
  config = parseUnitelConfig(process.env);
} catch (error) {
  if (error instanceof EnvValidationError) fail(error.message);
  throw error;
}
if (config === null) fail('UNITEL_BASE_URL is not set: nothing to send through.');

const senderId = values.sender ?? [...config.accounts.keys()][0] ?? '';
const account = config.accounts.get(senderId);
if (account === undefined) {
  fail(
    `No Unitel account for Sender ID "${senderId}". Known: ${[...config.accounts.keys()].join(', ')}`,
  );
}
const serialNo = values.serial ?? `9${String(Date.now())}`;
if (!/^\d{1,15}$/.test(serialNo)) fail('--serial must be 1 to 15 digits.');

const text = `Avisa: SMS de teste (staging), ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.`;
const client = createUnitelClient(config);

process.stdout.write(
  `Sending 1 SMS (${String(smsParts(text))} part) to ${maskPhone(phone.e164)} ` +
    `from ${senderId} via ${new URL(config.baseUrl).host}, SerialNo ${serialNo}...\n`,
);
const started = Date.now();
const result = await client.sendSms({
  clientId: account.clientId,
  token: account.token,
  serialNo,
  msisdn: phone.e164.replace(/^\+/, ''),
  text,
});
client.close();
const mapped = mapUnitelResult(result);

process.stdout.write(
  `${JSON.stringify(
    {
      elapsedMs: Date.now() - started,
      unitel:
        result.kind === 'answer'
          ? {
              httpStatus: result.httpStatus,
              responseCode: result.reply?.responseCode ?? null,
              responseDesc: result.reply?.responseDesc ?? null,
              serialNo: result.reply?.serialNo ?? null,
            }
          : { noAnswer: result.reason, code: result.code ?? null, requestSent: result.sent },
      avisa: {
        outcome: mapped.outcome,
        errorCode: mapped.errorCode ?? null,
        ambiguous: mapped.ambiguous,
        configFault: mapped.configFault,
      },
    },
    null,
    2,
  )}\n`,
);
if (mapped.ambiguous) {
  process.stdout.write('No clear answer: the SMS may still arrive. Do not resend at once.\n');
}
process.exit(mapped.outcome === 'sent' ? 0 : 1);
