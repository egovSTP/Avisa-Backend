/**
 * Bounces and the suppression list (T3.3) against a real PostgreSQL, set up as in
 * production (migrations as avisa_migrator, queries as avisa_app):
 *
 * - sample DSNs (src/modules/bounces/fixtures), rewritten to name real deliveries: a hard
 *   bounce, a delay warning, a soft failure, a policy block matched through
 *   X-Avisa-Notification, an auto-reply and a read receipt (not bounces), a forged
 *   report and an unknown one;
 * - suppression: at once for 5.1.x, after three other hard bounces; a request to a
 *   suppressed address fails its e-mail channel at once (EMAIL_SUPPRESSED, with its
 *   webhook) while the other channels go ahead; removal, and suppression again;
 * - the bounce job: what goes to which folder, and one worker at a time.
 *
 * The IMAP side itself (imapflow against a real server) is bounce-mailbox.int.test.ts.
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import type {
  BounceMailbox,
  MailboxDisposition,
  MailboxMessage,
} from '../../src/channels/email/bounce-mailbox.js';
import { createPool } from '../../src/db/pool.js';
import { bounceJob } from '../../src/modules/bounces/job.js';
import { bounceProcessor, type BounceProcessor } from '../../src/modules/bounces/processor.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import {
  deliveryStateMachine,
  type DeliveryStateMachine,
} from '../../src/modules/deliveries/state-machine.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import { notificationService } from '../../src/modules/notifications/service.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import {
  listSuppressions,
  pgSuppressionLookup,
  removeSuppression,
} from '../../src/modules/suppressions/repository.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import { webhookRecorder } from '../../src/modules/webhooks/recorder.js';
import { pgWebhookRepository } from '../../src/modules/webhooks/repository.js';
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { pgBossDeliveryQueue } from '../../src/queue/delivery-queue.js';
import { pgBossWebhookQueue } from '../../src/queue/webhook-queue.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { runPrisma } from './support/prisma.js';

const logs = captureLogs();
const logger = logs.logger;
const DOMAIN = 'avisa.gov.st';

let database: TestDatabase;
let pool: pg.Pool;
let queue: QueueRuntime;
let stateMachine: DeliveryStateMachine;
let processor: BounceProcessor;
let submitService: ReturnType<typeof notificationService>;
let govpay: SystemPrincipal;
let counter = 0;

// --- sample DSNs ---------------------------------------------------------------------

/** What each fixture names, to be replaced by a real delivery. */
const PLACEHOLDERS: Record<string, { delivery?: string; notification: string; recipient: string }> =
  {
    'hard-bounce.eml': {
      delivery: '0193a7c0-0000-7000-8000-000000000001',
      notification: '0193a7c0-0000-7000-8000-0000000000aa',
      recipient: 'joana.silva@example.org',
    },
    'soft-bounce-delayed.eml': {
      delivery: '0193a7c0-0000-7000-8000-000000000002',
      notification: '0193a7c0-0000-7000-8000-0000000000bb',
      recipient: 'pedro@example.org',
    },
    'soft-bounce-failed.eml': {
      delivery: '0193a7c0-0000-7000-8000-000000000002',
      notification: '0193a7c0-0000-7000-8000-0000000000bb',
      recipient: 'pedro@example.org',
    },
    // Matched through X-Avisa-Notification only: a relay rewrote the Message-ID.
    'policy-bounce-gmail.eml': {
      notification: '0193A7C0-0000-7000-8000-0000000000CC',
      recipient: 'Ana.Costa@Gmail.com',
    },
  };

function fixture(name: string): string {
  return readFileSync(
    new URL(`../../src/modules/bounces/fixtures/${name}`, import.meta.url),
    'utf8',
  );
}

interface Sent {
  notificationId: string;
  deliveryId: string;
  recipient: string;
}

/** The fixture, about this delivery (and recipient, unless another is given). */
function dsn(name: string, sent: Sent, reportedRecipient = sent.recipient): Buffer {
  const placeholder = PLACEHOLDERS[name];
  if (placeholder === undefined) throw new Error(`no placeholders for ${name}`);
  let text = fixture(name)
    .replaceAll(placeholder.notification, sent.notificationId)
    .replaceAll(placeholder.recipient, reportedRecipient);
  if (placeholder.delivery !== undefined) {
    text = text.replaceAll(placeholder.delivery, sent.deliveryId);
  }
  return Buffer.from(text);
}

// --- helpers -------------------------------------------------------------------------

async function one<T extends pg.QueryResultRow>(sql: string, values: unknown[] = []): Promise<T> {
  const row = (await pool.query<T>(sql, values)).rows[0];
  if (row === undefined) throw new Error(`no row from: ${sql}`);
  return row;
}

/** A new e-mail notification to the address, accepted and then sent by "SMTP". */
async function sentEmail(recipient = `pessoa${String(++counter)}@example.org`): Promise<Sent> {
  const { notification } = await submitService.submit(govpay, `bounce-${String(++counter)}`, {
    channels: ['email'],
    recipient: { email: recipient.toLowerCase() },
    text: { emailSubject: 'Aviso', emailText: 'Olá.' },
  });
  const { id: deliveryId } = await one<{ id: string }>(
    `SELECT id FROM deliveries WHERE notification_id = $1 AND channel = 'email'`,
    [notification.id],
  );
  await stateMachine.transition({
    deliveryId,
    to: 'sent',
    providerRef: `<${deliveryId}@${DOMAIN}>`,
    providerStatus: '250',
  });
  return { notificationId: notification.id, deliveryId, recipient };
}

async function delivery(id: string) {
  return one<{ status: string; last_error: string | null }>(
    'SELECT status, last_error FROM deliveries WHERE id = $1',
    [id],
  );
}

async function bounces(deliveryId: string) {
  return (
    await pool.query<{
      address: string;
      action: string;
      status: string;
      diagnostic: string | null;
    }>('SELECT address, action, status, diagnostic FROM email_bounces WHERE delivery_id = $1', [
      deliveryId,
    ])
  ).rows;
}

async function suppression(address: string) {
  return (
    await pool.query<{ reason: string; status: string; removed_at: Date | null }>(
      'SELECT reason, status, removed_at FROM email_suppressions WHERE address = $1',
      [address.toLowerCase()],
    )
  ).rows[0];
}

const ARRIVED = new Date('2026-12-14T10:00:05Z');

// --- setup ---------------------------------------------------------------------------

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);

  pool = createPool({ databaseUrl: database.roles.appUrl, applicationName: 'bounces', logger });
  queue = createQueueRuntime({
    databaseUrl: database.roles.appUrl,
    applicationName: 'bounces-queue',
    logger,
  });
  queue.start();
  await queue.started();

  await pool.query(
    `INSERT INTO institutions (id, name, status, synced_at) VALUES ('inst-financas', 'Finanças', 'active', now())`,
  );
  const system = await one<{ id: string }>(
    `INSERT INTO systems (name, display_name, institution_id, webhook_url)
     VALUES ('govpay', 'GovPay', 'inst-financas', 'https://govpay.example.org/hooks') RETURNING id`,
  );
  const sender = await one<{ id: string }>(
    `INSERT INTO sms_senders (name) VALUES ('GOVPAY') RETURNING id`,
  );
  await pool.query('INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)', [
    system.id,
    sender.id,
  ]);
  await pool.query('UPDATE systems SET default_sms_sender_id = $1 WHERE id = $2', [
    sender.id,
    system.id,
  ]);
  govpay = {
    kind: 'system',
    systemId: system.id,
    systemName: 'govpay',
    institutionId: 'inst-financas',
    apiKeyPrefix: 'avisa_test0000',
  };

  stateMachine = deliveryStateMachine({
    pool,
    events: deliveryEventBus(logger),
    metrics: deliveryMetrics(),
    logger,
    inTransaction: [webhookRecorder(pgWebhookRepository(), pgBossWebhookQueue(queue))],
  });
  submitService = notificationService({
    pool,
    notifications: pgNotificationRepository(pool),
    senders: pgSenderLookup(pool),
    templates: pgTemplateLookup(pool),
    templateService: templateService(),
    queue: pgBossDeliveryQueue(queue),
    suppressions: pgSuppressionLookup(pool),
    stateMachine,
    logger,
    contentRetentionDays: 90,
  });
  processor = bounceProcessor({
    pool,
    stateMachine,
    logger,
    messageIdDomain: DOMAIN,
    suppressAfter: 3,
    windowDays: 30,
  });
}, DATABASE_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await queue.stop();
  await pool.end();
  await database.stop();
});

// --- bounces -------------------------------------------------------------------------

describe('a hard bounce (5.1.1)', () => {
  it('fails the delivery with the DSN status, records it and suppresses the address', async () => {
    const sent = await sentEmail();

    await expect(processor.process(dsn('hard-bounce.eml', sent), ARRIVED)).resolves.toBe(
      'processed',
    );

    expect(await delivery(sent.deliveryId)).toEqual({
      status: 'failed',
      last_error: 'BOUNCE_5.1.1',
    });
    const event = await one<{ from_status: string; provider_status: string; occurred_at: Date }>(
      `SELECT from_status, provider_status, occurred_at FROM delivery_events
        WHERE delivery_id = $1 AND to_status = 'failed'`,
      [sent.deliveryId],
    );
    expect(event).toEqual({ from_status: 'sent', provider_status: '5.1.1', occurred_at: ARRIVED });
    const [bounce] = await bounces(sent.deliveryId);
    expect(bounce).toMatchObject({ address: sent.recipient, action: 'failed', status: '5.1.1' });
    // The remote server's words are kept, with the address masked.
    expect(bounce?.diagnostic).toContain('550 5.1.1');
    expect(bounce?.diagnostic).not.toContain(sent.recipient);
    expect(await suppression(sent.recipient)).toMatchObject({
      reason: 'invalid_address',
      status: '5.1.1',
      removed_at: null,
    });
    // The change is reported to the system.
    const webhook = await one<{ n: number }>(
      `SELECT count(*)::int AS n FROM webhook_dispatches w
         JOIN delivery_events e ON e.id = w.delivery_event_id
        WHERE e.delivery_id = $1 AND e.to_status = 'failed'`,
      [sent.deliveryId],
    );
    expect(webhook.n).toBe(1);
  });

  it('read twice, changes nothing the second time', async () => {
    const sent = await sentEmail();
    const raw = dsn('hard-bounce.eml', sent);

    await processor.process(raw, ARRIVED);
    await expect(processor.process(raw, ARRIVED)).resolves.toBe('processed');

    expect(await bounces(sent.deliveryId)).toHaveLength(1);
    const events = await one<{ n: number }>(
      'SELECT count(*)::int AS n FROM delivery_events WHERE delivery_id = $1',
      [sent.deliveryId],
    );
    expect(events.n).toBe(3); // queued, sent, failed
  });

  it('never logs the whole address', () => {
    expect(logs.text()).not.toMatch(/pessoa\d+@example\.org/);
  });
});

describe('soft bounces', () => {
  it('a delay warning (4.4.7) is recorded and the e-mail stays sent', async () => {
    const sent = await sentEmail();

    await expect(processor.process(dsn('soft-bounce-delayed.eml', sent), ARRIVED)).resolves.toBe(
      'processed',
    );

    expect(await delivery(sent.deliveryId)).toEqual({ status: 'sent', last_error: null });
    expect(await bounces(sent.deliveryId)).toEqual([
      expect.objectContaining({ action: 'delayed', status: '4.4.7' }),
    ]);
    expect(await suppression(sent.recipient)).toBeUndefined();
  });

  it('a soft failure (the server gave up on 4.2.2) fails the e-mail, without suppressing', async () => {
    const sent = await sentEmail();

    await processor.process(dsn('soft-bounce-failed.eml', sent), ARRIVED);

    expect(await delivery(sent.deliveryId)).toEqual({
      status: 'failed',
      last_error: 'BOUNCE_4.2.2',
    });
    expect(await suppression(sent.recipient)).toBeUndefined();
  });
});

describe('other hard bounces (5.7.1)', () => {
  it('are matched through X-Avisa-Notification and suppress after the third', async () => {
    const address = 'Ana.Costa@Gmail.com';
    for (let i = 1; i <= 3; i++) {
      const sent = await sentEmail(address);
      await expect(processor.process(dsn('policy-bounce-gmail.eml', sent), ARRIVED)).resolves.toBe(
        'processed',
      );
      expect(await delivery(sent.deliveryId)).toEqual({
        status: 'failed',
        last_error: 'BOUNCE_5.7.1',
      });
      if (i < 3) expect(await suppression(address)).toBeUndefined();
    }
    expect(await suppression(address)).toMatchObject({
      reason: 'repeated_hard_bounces',
      status: '5.7.1',
    });
  });
});

describe('mail that is not a bounce of ours', () => {
  it('an auto-reply or a read receipt is unrelated, and nothing is written', async () => {
    const before = await one<{ n: number }>('SELECT count(*)::int AS n FROM email_bounces');

    await expect(processor.process(Buffer.from(fixture('auto-reply.eml')), ARRIVED)).resolves.toBe(
      'unrelated',
    );
    await expect(
      processor.process(Buffer.from(fixture('read-receipt.eml')), ARRIVED),
    ).resolves.toBe('unrelated');

    expect(await one<{ n: number }>('SELECT count(*)::int AS n FROM email_bounces')).toEqual(
      before,
    );
  });

  it('a DSN about a message Avisa never sent is unmatched', async () => {
    const outcome = await processor.process(
      Buffer.from(fixture('hard-bounce.eml')), // ids that exist nowhere
      ARRIVED,
    );
    expect(outcome).toBe('unmatched');
  });

  it('a DSN naming another recipient than the delivery is not believed', async () => {
    const sent = await sentEmail();

    const outcome = await processor.process(
      dsn('hard-bounce.eml', sent, 'someone-else@example.org'),
      ARRIVED,
    );

    expect(outcome).toBe('unmatched');
    expect(await delivery(sent.deliveryId)).toEqual({ status: 'sent', last_error: null });
    expect(await suppression('someone-else@example.org')).toBeUndefined();
  });
});

// --- the suppression list at request time --------------------------------------------

describe('a request to a suppressed address', () => {
  let address: string;

  beforeAll(async () => {
    const sent = await sentEmail();
    address = sent.recipient;
    await processor.process(dsn('hard-bounce.eml', sent), ARRIVED);
  });

  it('fails its e-mail channel at once with EMAIL_SUPPRESSED; the SMS goes ahead', async () => {
    const { notification } = await submitService.submit(govpay, 'suppressed-1', {
      channels: ['sms', 'email'],
      recipient: { phone: '+2399912345', email: address },
      text: { sms: 'Olá.', emailSubject: 'Aviso', emailText: 'Olá.' },
    });

    expect(notification.deliveries).toEqual([
      { channel: 'sms', status: 'queued' },
      { channel: 'email', status: 'failed' },
    ]);
    const view = await submitService.get(govpay, notification.id);
    expect(view.deliveries.find((d) => d.channel === 'email')).toMatchObject({
      status: 'failed',
      lastError: 'EMAIL_SUPPRESSED',
      attempts: 0,
    });

    // Only the SMS was enqueued; the failure has its event and its webhook.
    const jobs = await pool.query<{ name: string }>(
      `SELECT name FROM pgboss.job WHERE data->>'notificationId' = $1`,
      [notification.id],
    );
    expect(jobs.rows.map((j) => j.name).sort()).toEqual(['deliver-sms', 'webhook']);
  });

  it('is checked whatever the case of the address', async () => {
    const lookup = pgSuppressionLookup(pool);
    await expect(lookup.isSuppressed(address.toUpperCase())).resolves.toBe(true);
  });

  it('is sent again once an admin removes the address, and suppressed again on a new bounce', async () => {
    expect((await listSuppressions(pool)).map((s) => s.address)).toContain(address);

    await expect(removeSuppression(pool, address, 'admin-sub-1')).resolves.toBe(true);
    await expect(removeSuppression(pool, address, 'admin-sub-1')).resolves.toBe(false);
    expect((await suppression(address))?.removed_at).toBeInstanceOf(Date);

    const again = await submitService.submit(govpay, 'suppressed-2', {
      channels: ['email'],
      recipient: { email: address },
      text: { emailSubject: 'Aviso', emailText: 'Olá.' },
    });
    expect(again.notification.deliveries).toEqual([{ channel: 'email', status: 'queued' }]);

    const sent = await sentEmail(address);
    await processor.process(dsn('hard-bounce.eml', sent), ARRIVED);
    expect(await suppression(address)).toMatchObject({
      reason: 'invalid_address',
      removed_at: null,
    });
  });

  it('counts other hard bounces again from the removal', async () => {
    const address2 = 'Ana.Costa@Gmail.com'; // suppressed above after three 5.7.1
    await removeSuppression(pool, address2, 'admin-sub-1');

    const sent = await sentEmail(address2);
    await processor.process(dsn('policy-bounce-gmail.eml', sent), ARRIVED);

    expect((await suppression(address2))?.removed_at).toBeInstanceOf(Date);
  });
});

// --- the job -------------------------------------------------------------------------

/** A mailbox in memory: what the job moved where. */
function memoryMailbox(messages: Buffer[], gate?: Promise<void>) {
  const moved: Record<MailboxDisposition, number[]> = { processed: [], ignored: [] };
  const mailbox: BounceMailbox = {
    async drain(handle) {
      await gate;
      const result = { processed: 0, ignored: 0, failed: 0, remaining: 0 };
      for (const [index, source] of messages.entries()) {
        const message: MailboxMessage = { uid: index + 1, source, arrivedAt: ARRIVED };
        const disposition = await handle(message);
        moved[disposition].push(message.uid);
        result[disposition] += 1;
      }
      messages.length = 0;
      return result;
    },
  };
  return { mailbox, moved };
}

describe('the bounce job', () => {
  it('moves processed bounces and everything else to their folders', async () => {
    const sent = await sentEmail();
    const { mailbox, moved } = memoryMailbox([
      Buffer.from(fixture('auto-reply.eml')),
      dsn('hard-bounce.eml', sent),
      Buffer.from(fixture('hard-bounce.eml')), // about nothing of ours
    ]);
    const job = bounceJob({ pool, mailbox, processor, logger, intervalMs: 60_000 });

    await expect(job.runOnce()).resolves.toEqual({
      kind: 'ran',
      result: { processed: 1, ignored: 2, failed: 0, remaining: 0 },
    });
    expect(moved).toEqual({ processed: [2], ignored: [1, 3] });
    expect(await delivery(sent.deliveryId)).toMatchObject({ status: 'failed' });
  });

  it('runs in one worker at a time', async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const first = bounceJob({
      pool,
      mailbox: memoryMailbox([], gate).mailbox,
      processor,
      logger,
      intervalMs: 60_000,
    });
    // Another worker process: its own pool, so its own database session.
    const otherPool = createPool({
      databaseUrl: database.roles?.appUrl ?? '',
      applicationName: 'other-worker',
      logger,
    });
    const second = bounceJob({
      pool: otherPool,
      mailbox: memoryMailbox([]).mailbox,
      processor,
      logger,
      intervalMs: 60_000,
    });
    try {
      const running = first.runOnce();
      await new Promise((resolve) => setTimeout(resolve, 200)); // the first has the lock

      await expect(second.runOnce()).resolves.toEqual({ kind: 'skipped' });
      open();
      await expect(running).resolves.toMatchObject({ kind: 'ran' });
      // Released: the next run gets it.
      await expect(second.runOnce()).resolves.toMatchObject({ kind: 'ran' });
    } finally {
      open();
      await otherPool.end();
    }
  });

  it('leaves a message it could not handle, and reports why', async () => {
    const failing: BounceProcessor = {
      process: () => Promise.reject(new Error('database is down')),
    };
    const mailbox: BounceMailbox = {
      async drain(handle) {
        try {
          await handle({ uid: 1, source: Buffer.from('x'), arrivedAt: ARRIVED });
        } catch (error) {
          return { processed: 0, ignored: 0, failed: 1, remaining: 1, error };
        }
        throw new Error('handle should have failed');
      },
    };
    const job = bounceJob({ pool, mailbox, processor: failing, logger, intervalMs: 60_000 });

    await expect(job.runOnce()).resolves.toMatchObject({
      kind: 'ran',
      result: { failed: 1, remaining: 1 },
    });
    const alert = logs.lines().find((line) => line.alert === 'bounces');
    expect(alert?.message).toContain('stays in the mailbox');
  });
});
