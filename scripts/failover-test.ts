/**
 * Failover test (T4.4 acceptance, docs/runbook.md#failover-test): a burst of SMS
 * notifications through the load balancer while one API instance and one worker
 * instance are killed. Passes when every notification was accepted exactly once, every
 * delivery left queued (sent, delivered or failed), and nothing went to the provider twice.
 *
 *   npx tsx scripts/failover-test.ts --url https://avisa-api-staging.inic.internal \
 *     --kill-api "ssh app1 docker kill avisa-api-1" \
 *     --kill-worker "ssh app2 docker kill avisa-worker-1"
 *
 * Environment (never on the command line):
 *   FAILOVER_API_KEY          an API key of a test system with an SMS sender (required)
 *   PDI_GATEWAY_SECRET        when Avisa requires it: the header the PDI would add
 *   FAILOVER_DATABASE_URL     optional, read only (avisa_backup will do): checks in the
 *                             database that no delivery was sent twice
 *   FAILOVER_SIM_URL          optional, the Unitel simulator: checks that it received
 *                             each SerialNo once
 *
 * Options: --count (100), --concurrency (10), --phone (+2399900000: the first test
 * number (+239 and 7 digits); each notification takes the next), --kill-api-at / --kill-worker-at (after this
 * many answers: 30 and 50), --timeout seconds for every delivery to settle (600).
 *
 * The client behaves as a State system should: a request that gets no answer, a 502, 503
 * or 504 is repeated with the same Idempotency-Key. Prints ids and counts only.
 */
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import pg from 'pg';

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    count: { type: 'string', default: '100' },
    concurrency: { type: 'string', default: '10' },
    phone: { type: 'string', default: '+2399900000' },
    'kill-api': { type: 'string' },
    'kill-worker': { type: 'string' },
    'kill-api-at': { type: 'string', default: '30' },
    'kill-worker-at': { type: 'string', default: '50' },
    timeout: { type: 'string', default: '600' },
  },
});

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}
const base = values.url?.replace(/\/+$/, '') ?? fail('--url is required');
const apiKey = process.env.FAILOVER_API_KEY ?? fail('FAILOVER_API_KEY is required');
const count = Number(values.count);
const concurrency = Number(values.concurrency);
const killApiAt = Number(values['kill-api-at']);
const killWorkerAt = Number(values['kill-worker-at']);
const timeoutMs = Number(values.timeout) * 1000;
const firstPhone = BigInt(values.phone.replace(/\D/g, ''));

const headers: Record<string, string> = {
  'X-API-Key': apiKey,
  'Content-Type': 'application/json',
  ...(process.env.PDI_GATEWAY_SECRET === undefined
    ? {}
    : { 'X-PDI-Gateway-Secret': process.env.PDI_GATEWAY_SECRET }),
};

function log(line: string): void {
  process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${line}\n`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Accepted {
  key: string;
  id: string;
  /** Requests it took (1 when the first was answered). */
  tries: number;
}

const RETRYABLE = new Set([502, 503, 504]);

/** POST with the same Idempotency-Key until Avisa answers 202, as a well-behaved system. */
async function submit(i: number, key: string): Promise<Accepted> {
  const body = JSON.stringify({
    channels: ['sms'],
    recipient: { phone: `+${String(firstPhone + BigInt(i))}` },
    text: { sms: `Teste de failover do Avisa ${String(i + 1)}.` },
    reference: `failover-${String(i + 1)}`,
  });
  for (let tries = 1; tries <= 20; tries++) {
    try {
      const res = await fetch(`${base}/notifications`, {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': key },
        body,
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 202) {
        const json = (await res.json()) as { id: string };
        return { key, id: json.id, tries };
      }
      if (!RETRYABLE.has(res.status)) {
        throw new Error(`HTTP ${String(res.status)}: ${(await res.text()).slice(0, 300)}`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('HTTP ')) throw error;
      // No answer (connection cut, timeout): the request may or may not have arrived.
    }
    await sleep(Math.min(250 * 2 ** tries, 5_000));
  }
  throw new Error(`notification ${String(i + 1)}: no answer after 20 tries`);
}

function run(command: string | undefined, what: string): void {
  if (command === undefined) {
    log(`(no --kill-${what}: nothing killed)`);
    return;
  }
  log(`killing ${what}: ${command}`);
  try {
    execSync(command, { stdio: 'inherit', timeout: 30_000 });
  } catch (error) {
    log(`kill ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function burst(): Promise<Accepted[]> {
  const keys = Array.from({ length: count }, () => randomUUID());
  const accepted: Accepted[] = new Array<Accepted>(count);
  let answered = 0;
  let next = 0;
  let apiKilled = false;
  let workerKilled = false;
  async function lane(): Promise<void> {
    while (next < count) {
      const i = next++;
      accepted[i] = await submit(i, keys[i] ?? '');
      answered++;
      if (!apiKilled && answered >= killApiAt) {
        apiKilled = true;
        run(values['kill-api'], 'api');
      }
      if (!workerKilled && answered >= killWorkerAt) {
        workerKilled = true;
        run(values['kill-worker'], 'worker');
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => lane()));
  return accepted;
}

interface NotificationView {
  id: string;
  deliveries: { channel: string; status: string; attempts: number }[];
}

async function settle(ids: readonly string[]): Promise<Map<string, NotificationView>> {
  const views = new Map<string, NotificationView>();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (const id of ids) {
      const seen = views.get(id);
      if (seen?.deliveries.every((d) => d.status !== 'queued')) continue;
      try {
        const res = await fetch(`${base}/notifications/${id}`, {
          headers,
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) views.set(id, (await res.json()) as NotificationView);
      } catch {
        // An instance going down: the next round asks again.
      }
    }
    const pending = ids.filter(
      (id) => views.get(id)?.deliveries.every((d) => d.status !== 'queued') !== true,
    );
    if (pending.length === 0) return views;
    if (Date.now() > deadline) {
      log(`${String(pending.length)} notification(s) still queued at the timeout`);
      return views;
    }
    log(`${String(pending.length)} notification(s) still queued`);
    await sleep(5_000);
  }
}

const problems: string[] = [];
const started = Date.now();
log(`burst of ${String(count)} SMS notifications to ${base}`);
const accepted = await burst();
const repeated = accepted.filter((a) => a.tries > 1).length;
log(`all ${String(count)} accepted (${String(repeated)} needed more than one request)`);

const ids = accepted.map((a) => a.id);
if (new Set(ids).size !== count) {
  problems.push(`${String(count - new Set(ids).size)} notification id(s) appear twice`);
}

// Idempotency: the same keys again must give the same notifications, marked as replays.
let mismatched = 0;
for (const a of accepted.slice(0, 20)) {
  const again = await fetch(`${base}/notifications`, {
    method: 'POST',
    headers: { ...headers, 'Idempotency-Key': a.key },
    body: JSON.stringify({
      channels: ['sms'],
      recipient: { phone: `+${String(firstPhone + BigInt(accepted.indexOf(a)))}` },
      text: { sms: `Teste de failover do Avisa ${String(accepted.indexOf(a) + 1)}.` },
      reference: `failover-${String(accepted.indexOf(a) + 1)}`,
    }),
  });
  const json = (await again.json()) as { id?: string };
  if (
    again.status !== 202 ||
    json.id !== a.id ||
    again.headers.get('idempotent-replayed') !== 'true'
  ) {
    mismatched++;
  }
}
if (mismatched > 0)
  problems.push(`${String(mismatched)} repeated request(s) did not return the original`);

log('waiting for every delivery to leave queued');
const views = await settle(ids);
const statuses = new Map<string, number>();
for (const id of ids) {
  for (const d of views.get(id)?.deliveries ?? [
    { channel: 'sms', status: 'unknown', attempts: 0 },
  ]) {
    statuses.set(d.status, (statuses.get(d.status) ?? 0) + 1);
  }
}
log(`final statuses: ${[...statuses].map(([s, n]) => `${s}=${String(n)}`).join(' ')}`);
const unsettled = (statuses.get('queued') ?? 0) + (statuses.get('unknown') ?? 0);
if (unsettled > 0) problems.push(`${String(unsettled)} delivery(ies) did not reach a final status`);

if (process.env.FAILOVER_DATABASE_URL !== undefined) {
  const client = new pg.Client({ connectionString: process.env.FAILOVER_DATABASE_URL });
  await client.connect();
  try {
    const { rows } = await client.query<{
      deliveries: number;
      twice: number;
      notifications: number;
    }>(
      `SELECT count(DISTINCT d.id)::int AS deliveries,
              count(DISTINCT n.id)::int AS notifications,
              count(*) FILTER (WHERE e.sends > 1)::int AS twice
         FROM notifications n
         JOIN deliveries d ON d.notification_id = n.id
         LEFT JOIN LATERAL (
           SELECT count(*) AS sends FROM delivery_events ev
            WHERE ev.delivery_id = d.id AND ev.applied AND ev.from_status = 'queued'
              AND ev.to_status IN ('sent', 'delivered')) e ON true
        WHERE n.id = ANY($1::uuid[])`,
      [ids],
    );
    const row = rows[0];
    log(
      `database: ${String(row?.notifications)} notifications, ${String(row?.deliveries)} deliveries`,
    );
    if (row?.deliveries !== count)
      problems.push(`expected ${String(count)} deliveries, found ${String(row?.deliveries)}`);
    if ((row?.twice ?? 0) > 0)
      problems.push(`${String(row?.twice)} delivery(ies) recorded as sent twice`);
  } finally {
    await client.end();
  }
}

if (process.env.FAILOVER_SIM_URL !== undefined) {
  const res = await fetch(`${process.env.FAILOVER_SIM_URL.replace(/\/+$/, '')}/admin/messages`);
  const messages = (await res.json()) as { serialNo: string; acceptedAt: string }[];
  const since = new Date(started).toISOString();
  const bySerial = new Map<string, number>();
  for (const m of messages.filter((m) => m.acceptedAt >= since)) {
    bySerial.set(m.serialNo, (bySerial.get(m.serialNo) ?? 0) + 1);
  }
  const twice = [...bySerial.values()].filter((n) => n > 1).length;
  log(
    `simulator: ${String(bySerial.size)} distinct SerialNo, ${String(twice)} received more than once`,
  );
  if (twice > 0) problems.push(`${String(twice)} SMS reached the provider more than once`);
  if (bySerial.size !== (statuses.get('sent') ?? 0) + (statuses.get('delivered') ?? 0)) {
    problems.push(
      `the simulator holds ${String(bySerial.size)} SMS, Avisa reports ${String((statuses.get('sent') ?? 0) + (statuses.get('delivered') ?? 0))} sent`,
    );
  }
}

log(`took ${String(Math.round((Date.now() - started) / 1000))} s`);
if (problems.length > 0) {
  for (const p of problems) log(`FAIL: ${p}`);
  process.exit(1);
}
log('PASS: every notification accepted once, every delivery settled, none sent twice');
