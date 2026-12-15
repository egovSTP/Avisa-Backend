/**
 * The retention purge (T4.3) against a real PostgreSQL set up like production (migrations
 * as avisa_migrator, the service and the purge as avisa_app):
 *
 * - before its date a notification is left alone; after it, its content (variables,
 *   texts, subject, HTML) and its bounces' diagnostics are nulled, and its recipient is
 *   replaced by the masked form and the keyed hash; the delivery record stays;
 * - a second run changes nothing (idempotent);
 * - batches: a run stopped early leaves the rest for the next; two runs at once never
 *   take the same rows;
 * - only due rows can be purged, and avisa_app still cannot update notifications;
 * - the masks in SQL are the logger's (redact.ts);
 * - the lookup for a data subject request finds purged notifications by the hash;
 * - the pg-boss schedule runs the purge, and logs counts only.
 *
 * The date is moved with the superuser connection: avisa_app cannot change purge_after.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { SystemPrincipal } from '../../src/auth/principal.js';
import { createPool } from '../../src/db/pool.js';
import { maskEmail, maskPhone } from '../../src/logging/redact.js';
import { deliveryEventBus } from '../../src/modules/deliveries/events.js';
import { deliveryMetrics } from '../../src/modules/deliveries/metrics.js';
import { deliveryProcessor } from '../../src/modules/deliveries/processor.js';
import { pgDeliveryRepository } from '../../src/modules/deliveries/repository.js';
import { deliveryStateMachine } from '../../src/modules/deliveries/state-machine.js';
import { pgNotificationRepository } from '../../src/modules/notifications/repository.js';
import type { NotificationRequest } from '../../src/modules/notifications/schemas.js';
import { notificationService } from '../../src/modules/notifications/service.js';
import { findNotificationsTo } from '../../src/modules/retention/lookup.js';
import { retentionPurge, type RetentionPurge } from '../../src/modules/retention/purge.js';
import {
  parseRecipientHashKey,
  recipientHash,
} from '../../src/modules/retention/recipient-hash.js';
import { pgSenderLookup } from '../../src/modules/senders/repository.js';
import { pgSuppressionLookup } from '../../src/modules/suppressions/repository.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import { createQueueRuntime, type QueueRuntime } from '../../src/queue/boss.js';
import { pgBossDeliveryQueue } from '../../src/queue/delivery-queue.js';
import {
  RETENTION_PURGE_QUEUE,
  startRetentionPurge,
} from '../../src/queue/retention-purge-worker.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const key = parseRecipientHashKey(randomBytes(32).toString('base64'));
const logs = captureLogs();
const { logger } = logs;
let database: TestDatabase;
let superuser: pg.Client;
let pool: pg.Pool;
let queue: QueueRuntime;
let principal: SystemPrincipal;
let submitService: ReturnType<typeof notificationService>;

/** Every test gets its own phone numbers: 99 + a counter. */
let nextPhone = 10_000;
function phone(): { national: string; e164: string } {
  nextPhone += 1;
  const national = `99${String(nextPhone)}`;
  return { national, e164: `+239${national}` };
}

function purge(batchSize = 100): RetentionPurge {
  return retentionPurge({ pool, key, logger, batchSize });
}

async function submit(request: NotificationRequest): Promise<string> {
  const { notification } = await submitService.submit(principal, randomUUID(), request);
  return notification.id;
}

/** A notification to a phone and an address, with SMS and e-mail text. */
async function smsAndEmail(): Promise<{ id: string; phone: string; email: string }> {
  const to = phone();
  const email = `pessoa.${to.national}@example.org`;
  const id = await submit({
    channels: ['sms', 'email'],
    recipient: { phone: to.e164, email },
    text: {
      sms: `O seu código é ${to.national.slice(-4)}`,
      emailSubject: 'Pagamento recebido',
      emailText: 'Recebemos o seu pagamento de 1 500,00 STN.',
      emailHtml: '<p>Recebemos o seu pagamento de <b>1 500,00 STN</b>.</p>',
    },
  });
  return { id, phone: to.e164, email };
}

/** Moves the purge date into the past (or the future). */
async function dueIn(id: string, days: number): Promise<void> {
  await superuser.query(
    `UPDATE notification_contents SET purge_after = now() + make_interval(days => $2)
      WHERE notification_id = $1`,
    [id, days],
  );
}

interface Stored {
  recipient_phone: string | null;
  recipient_phone_hash: string | null;
  recipient_email: string | null;
  recipient_email_hash: string | null;
  variables: unknown;
  sms_text: string | null;
  email_subject: string | null;
  email_text: string | null;
  email_html: string | null;
  purged_at: Date | null;
}

async function stored(id: string): Promise<Stored> {
  const { rows } = await pool.query<Stored>(
    `SELECT n.recipient_phone, n.recipient_phone_hash, n.recipient_email, n.recipient_email_hash,
            c.variables, c.sms_text, c.email_subject, c.email_text, c.email_html, c.purged_at
       FROM notifications n JOIN notification_contents c ON c.notification_id = n.id
      WHERE n.id = $1`,
    [id],
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`no notification ${id}`);
  return row;
}

/** A bounce of the notification's e-mail, as the bounce job records it. */
async function bounce(notificationId: string, address: string): Promise<void> {
  await pool.query(
    `INSERT INTO email_bounces (delivery_id, address, action, status, diagnostic, source_key, arrived_at)
     SELECT d.id, $2, 'failed', '5.1.1', $3, $4, now()
       FROM deliveries d WHERE d.notification_id = $1 AND d.channel = 'email'`,
    [
      notificationId,
      address,
      `550 5.1.1 <${maskEmail(address)}>: Recipient address rejected`,
      randomBytes(32).toString('hex'),
    ],
  );
}

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  const appUrl = database.roles.appUrl;

  superuser = new pg.Client({ connectionString: database.url });
  await superuser.connect();
  pool = createPool({ databaseUrl: appUrl, applicationName: 'avisa-test-purge', logger });
  queue = createQueueRuntime({
    databaseUrl: appUrl,
    applicationName: 'avisa-test-purge-q',
    logger,
    boss: { schedule: true },
  });
  queue.start();
  await queue.started();

  await pool.query(
    `INSERT INTO institutions (id, name, status, synced_at) VALUES ('inst-financas', 'Finanças', 'active', now())`,
  );
  const system = await pool.query<{ id: string }>(
    `INSERT INTO systems (name, display_name, institution_id) VALUES ('govpay', 'GovPay', 'inst-financas')
     RETURNING id`,
  );
  const systemId = system.rows[0]?.id ?? '';
  const sender = await pool.query<{ id: string }>(
    `INSERT INTO sms_senders (name) VALUES ('GOV.ST') RETURNING id`,
  );
  await pool.query('INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)', [
    systemId,
    sender.rows[0]?.id,
  ]);
  await pool.query('UPDATE systems SET default_sms_sender_id = $1 WHERE id = $2', [
    sender.rows[0]?.id,
    systemId,
  ]);
  principal = {
    kind: 'system',
    systemId,
    systemName: 'govpay',
    institutionId: 'inst-financas',
    apiKeyPrefix: 'avisa_test0000',
  };
  submitService = notificationService({
    pool,
    notifications: pgNotificationRepository(pool),
    senders: pgSenderLookup(pool),
    templates: pgTemplateLookup(pool),
    templateService: templateService(),
    suppressions: pgSuppressionLookup(pool),
    stateMachine: deliveryStateMachine({
      pool,
      events: deliveryEventBus(logger),
      metrics: deliveryMetrics(),
      logger,
    }),
    queue: pgBossDeliveryQueue(queue),
    logger,
    contentRetentionDays: 90,
  });
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await queue.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await superuser.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

beforeEach(async () => {
  // Each test sees only what it makes due: everything older is pushed into the future.
  await superuser.query(
    `UPDATE notification_contents SET purge_after = now() + interval '90 days' WHERE purged_at IS NULL`,
  );
});

describe('the purge date', () => {
  it('is set when the notification is created, CONTENT_RETENTION_DAYS ahead', async () => {
    const { id } = await smsAndEmail();
    const { rows } = await pool.query<{ days: number }>(
      `SELECT extract(epoch FROM c.purge_after - n.created_at) / 86400 AS days
         FROM notification_contents c JOIN notifications n ON n.id = c.notification_id
        WHERE n.id = $1`,
      [id],
    );
    expect(Number(rows[0]?.days)).toBeCloseTo(90, 3);
  });
});

describe('the purge', () => {
  it('leaves a notification alone before its date', async () => {
    const n = await smsAndEmail();
    await dueIn(n.id, 1);

    expect(await purge().run()).toEqual({
      notifications: 0,
      bounces: 0,
      batches: 0,
      complete: true,
    });

    expect(await stored(n.id)).toMatchObject({
      recipient_phone: n.phone,
      recipient_phone_hash: null,
      recipient_email: n.email,
      recipient_email_hash: null,
      email_subject: 'Pagamento recebido',
      purged_at: null,
    });
  });

  it('after its date: nulls the content, masks and hashes the recipient, keeps the record', async () => {
    const n = await smsAndEmail();
    await bounce(n.id, n.email);
    const deliveriesBefore = await pool.query(
      `SELECT d.id, d.channel, d.status, count(e.id)::int AS events
         FROM deliveries d JOIN delivery_events e ON e.delivery_id = d.id
        WHERE d.notification_id = $1 GROUP BY d.id ORDER BY d.channel`,
      [n.id],
    );
    await dueIn(n.id, -1);

    expect(await purge().run()).toEqual({
      notifications: 1,
      bounces: 1,
      batches: 1,
      complete: true,
    });

    expect(await stored(n.id)).toEqual({
      recipient_phone: maskPhone(n.phone),
      recipient_phone_hash: recipientHash(key, n.phone),
      recipient_email: maskEmail(n.email),
      recipient_email_hash: recipientHash(key, n.email),
      variables: null,
      sms_text: null,
      email_subject: null,
      email_text: null,
      email_html: null,
      purged_at: expect.any(Date) as Date,
    });
    const bounces = await pool.query(
      `SELECT b.address, b.address_hash, b.diagnostic, b.status
         FROM email_bounces b JOIN deliveries d ON d.id = b.delivery_id
        WHERE d.notification_id = $1`,
      [n.id],
    );
    expect(bounces.rows).toEqual([
      {
        address: maskEmail(n.email),
        address_hash: recipientHash(key, n.email),
        diagnostic: null,
        status: '5.1.1',
      },
    ]);
    // The delivery record stays: deliveries and their events, untouched.
    const deliveriesAfter = await pool.query(
      `SELECT d.id, d.channel, d.status, count(e.id)::int AS events
         FROM deliveries d JOIN delivery_events e ON e.delivery_id = d.id
        WHERE d.notification_id = $1 GROUP BY d.id ORDER BY d.channel`,
      [n.id],
    );
    expect(deliveriesAfter.rows).toEqual(deliveriesBefore.rows);
  });

  it('purges a template notification’s variables, and a notification with no phone', async () => {
    const id = await submit({
      channels: ['email'],
      recipient: { email: 'so.email@example.org' },
      text: { emailSubject: 'Aviso', emailText: 'Texto do aviso.' },
    });
    // A template notification's variables, as the service stores them.
    await superuser.query(
      `UPDATE notification_contents SET variables = '{"nome": "Maria"}' WHERE notification_id = $1`,
      [id],
    );
    await dueIn(id, -1);

    await purge().run();

    expect(await stored(id)).toMatchObject({
      recipient_phone: null,
      recipient_phone_hash: null,
      recipient_email: 's***@example.org',
      recipient_email_hash: recipientHash(key, 'so.email@example.org'),
      variables: null,
    });
  });

  it('is idempotent: a second run changes nothing', async () => {
    const n = await smsAndEmail();
    await bounce(n.id, n.email);
    await dueIn(n.id, -1);
    await purge().run();
    const first = await stored(n.id);

    expect(await purge().run()).toEqual({
      notifications: 0,
      bounces: 0,
      batches: 0,
      complete: true,
    });
    expect(await stored(n.id)).toEqual(first);
  });

  it('works in batches and carries on where a stopped run left off', async () => {
    const due = await Promise.all([1, 2, 3, 4, 5].map(() => smsAndEmail()));
    for (const n of due) await dueIn(n.id, -1);

    const stopped = new AbortController();
    stopped.abort();
    expect(await purge(2).run(stopped.signal)).toEqual({
      notifications: 0,
      bounces: 0,
      batches: 0,
      complete: false,
    });
    expect(await purge(2).run()).toEqual({
      notifications: 5,
      bounces: 0,
      batches: 3,
      complete: true,
    });
    for (const n of due) expect((await stored(n.id)).purged_at).not.toBeNull();
  });

  it('stops starting batches when out of time, the rest left for the next run', async () => {
    const due = await Promise.all([1, 2, 3].map(() => smsAndEmail()));
    for (const n of due) await dueIn(n.id, -1);

    const outOfTime = retentionPurge({ pool, key, logger, batchSize: 1, maxRunMs: 0 });
    expect((await outOfTime.run()).complete).toBe(false);
    expect((await purge(1).run()).notifications).toBe(3);
  });

  it('two runs at once never take the same rows', async () => {
    const due = await Promise.all([1, 2, 3, 4, 5, 6].map(() => smsAndEmail()));
    for (const n of due) await dueIn(n.id, -1);

    const [a, b] = await Promise.all([purge(1).run(), purge(1).run()]);

    expect(a.notifications + b.notifications).toBe(6);
    for (const n of due) {
      expect((await stored(n.id)).recipient_phone_hash).toBe(recipientHash(key, n.phone));
    }
  });
});

describe('a delivery still queued when its content is purged', () => {
  it('fails with CONTENT_PURGED, and nothing is sent', async () => {
    const n = await smsAndEmail();
    await dueIn(n.id, -1);
    await purge().run();
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM deliveries WHERE notification_id = $1 AND channel = 'sms'`,
      [n.id],
    );
    const deliveryId = rows[0]?.id ?? '';
    const sent: string[] = [];
    const processor = deliveryProcessor({
      pool,
      repository: pgDeliveryRepository(),
      stateMachine: deliveryStateMachine({
        pool,
        events: deliveryEventBus(logger),
        metrics: deliveryMetrics(),
        logger,
      }),
      handlers: {
        sms: {
          channel: 'sms',
          send: (delivery) => {
            sent.push(delivery.deliveryId);
            return Promise.resolve({ outcome: 'sent', providerRef: 'never' });
          },
        },
      },
      metrics: deliveryMetrics(),
      logger,
      maxAttempts: { sms: 3, email: 3, inapp: 3 },
    });

    await processor.process({
      id: deliveryId,
      data: { deliveryId, notificationId: n.id, channel: 'sms' },
      retryCount: 0,
      retryLimit: 5,
      signal: new AbortController().signal,
    });

    expect(sent).toEqual([]);
    const after = await pool.query<{ status: string; last_error: string }>(
      'SELECT status, last_error FROM deliveries WHERE id = $1',
      [deliveryId],
    );
    expect(after.rows[0]).toMatchObject({ status: 'failed', last_error: 'CONTENT_PURGED' });
  });
});

describe('what avisa_app may do', () => {
  it('retention_purge_apply touches only rows that are due', async () => {
    const n = await smsAndEmail();
    await dueIn(n.id, 1);

    const { rows } = await pool.query(
      'SELECT * FROM retention_purge_apply($1::uuid[], $2::text[], $3::text[])',
      [[n.id], ['0'.repeat(64)], ['0'.repeat(64)]],
    );

    expect(rows).toEqual([{ purged_notifications: 0, purged_bounces: 0 }]);
    expect((await stored(n.id)).recipient_phone).toBe(n.phone);
  });

  it('retention_purge_apply refuses a recipient without its hash', async () => {
    const n = await smsAndEmail();
    await dueIn(n.id, -1);

    await expect(
      pool.query('SELECT * FROM retention_purge_apply($1::uuid[], $2::text[], $3::text[])', [
        [n.id],
        [null],
        [recipientHash(key, n.email)],
      ]),
    ).rejects.toThrow('a recipient is missing its hash');
    expect((await stored(n.id)).purged_at).toBeNull();
  });

  it('cannot update a notification or a bounce directly', async () => {
    const n = await smsAndEmail();
    await expect(
      pool.query(`UPDATE notifications SET recipient_phone = '99***45' WHERE id = $1`, [n.id]),
    ).rejects.toThrow('permission denied');
    await expect(pool.query(`UPDATE email_bounces SET diagnostic = NULL`)).rejects.toThrow(
      'permission denied',
    );
  });

  it('a masked phone needs its hash, and a hash its mask (CHECK)', async () => {
    const n = await smsAndEmail();
    await expect(
      superuser.query(`UPDATE notifications SET recipient_phone = '99***45' WHERE id = $1`, [n.id]),
    ).rejects.toThrow('notifications_phone_e164');
    await expect(
      superuser.query(`UPDATE notifications SET recipient_phone_hash = $2 WHERE id = $1`, [
        n.id,
        'a'.repeat(64),
      ]),
    ).rejects.toThrow('notifications_phone_hash');
    await expect(
      superuser.query(
        `UPDATE notification_contents SET purged_at = now() WHERE notification_id = $1`,
        [n.id],
      ),
    ).rejects.toThrow('notification_contents_purged_empty');
  });
});

describe('the masks in SQL', () => {
  it.each(['+2399912345', '+2399000001', '9912345', '1234'])(
    'mask the phone %s as maskPhone does',
    async (value) => {
      const { rows } = await pool.query<{ masked: string }>(
        'SELECT retention_mask_phone($1) AS masked',
        [value],
      );
      expect(rows[0]?.masked).toBe(maskPhone(value));
    },
  );

  it.each(['joana.silva@example.org', 'j@example.org', 'maria+avisa@financas.gov.st'])(
    'mask the address %s as maskEmail does',
    async (value) => {
      const { rows } = await pool.query<{ masked: string }>(
        'SELECT retention_mask_email($1) AS masked',
        [value],
      );
      expect(rows[0]?.masked).toBe(maskEmail(value));
    },
  );
});

describe('a data subject request', () => {
  it('finds a recipient’s notifications before and after the purge, never the content', async () => {
    const purged = await smsAndEmail();
    await dueIn(purged.id, -1);
    await purge().run();
    const kept = await submit({
      channels: ['sms'],
      recipient: { phone: purged.phone },
      text: { sms: 'Outra mensagem.' },
    });

    const found = await findNotificationsTo(pool, key, 'phone', purged.phone);

    expect(found.map((n) => [n.id, n.purgedAt === null])).toEqual([
      [kept, true],
      [purged.id, false],
    ]);
    expect(found[1]).toMatchObject({
      systemName: 'govpay',
      institutionId: 'inst-financas',
      // In the channel enum's order.
      deliveries: [
        { channel: 'sms', status: 'queued' },
        { channel: 'email', status: 'queued' },
      ],
    });
    expect((await findNotificationsTo(pool, key, 'email', purged.email)).map((n) => n.id)).toEqual([
      purged.id,
    ]);
    // Without the key, only what is not purged yet.
    expect((await findNotificationsTo(pool, null, 'phone', purged.phone)).map((n) => n.id)).toEqual(
      [kept],
    );
  });
});

describe('the schedule', () => {
  it('runs the purge from its pg-boss queue, and logs counts only', async () => {
    const n = await smsAndEmail();
    await dueIn(n.id, -1);
    const boss = await queue.started();
    await startRetentionPurge(boss, purge(), '30 3 * * *', logger);

    const schedules = await boss.getSchedules();
    expect(schedules.map((s) => [s.name, s.cron, s.timezone])).toContainEqual([
      RETENTION_PURGE_QUEUE,
      '30 3 * * *',
      'UTC',
    ]);
    // The job the cron would put on the queue; it carries no data.
    await boss.send(RETENTION_PURGE_QUEUE, null);
    const deadline = Date.now() + 20_000;
    while ((await stored(n.id)).purged_at === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect((await stored(n.id)).purged_at).not.toBeNull();

    const finished = logs.lines().filter((l) => l.message === 'retention purge finished');
    expect(finished.length).toBeGreaterThan(0);
    for (const line of finished) {
      expect(Object.keys(line).sort()).toEqual([
        'batches',
        'bounces',
        'complete',
        'durationMs',
        'level',
        'message',
        'notifications',
        'service',
        'timestamp',
      ]);
    }
    const purgeLines = JSON.stringify(
      logs.lines().filter((l) => String(l.message).startsWith('retention purge')),
    );
    expect(purgeLines).not.toContain(n.id);
    expect(logs.text()).not.toContain(n.phone.slice(1));
    expect(logs.text()).not.toContain(n.email);
  });

  it('without the key: no schedule, and an alert', async () => {
    const boss = await queue.started();
    await startRetentionPurge(boss, null, '30 3 * * *', logger);

    expect((await boss.getSchedules()).map((s) => s.name)).not.toContain(RETENTION_PURGE_QUEUE);
    expect(logs.lines()).toContainEqual(
      expect.objectContaining({ level: 'error', alert: 'retention-purge' }),
    );
  });
});
