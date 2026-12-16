/**
 * The Prisma migrations against a real PostgreSQL set up like production
 * (support/database.ts with avisaRoles): applied by avisa_migrator, used by avisa_app.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { PRISMA_TIMEOUT_MS, runPrisma, type PrismaRun } from './support/prisma.js';

const TABLES = [
  'admin_audit_log',
  'deliveries',
  'delivery_events',
  'email_bounces',
  'email_rate_buckets',
  'email_send_slots',
  'email_senders',
  'email_suppressions',
  'inbox_items',
  'institutions',
  'notification_contents',
  'notifications',
  'people_lookups',
  'seen_logout_tokens',
  'settings',
  'sms_senders',
  'sms_usage_daily',
  'system_api_keys',
  'system_sms_senders',
  'system_webhook_secrets',
  'systems',
  'template_versions',
  'templates',
  'usage_daily',
  'usage_pending',
  'user_sessions',
  'webhook_attempts',
  'webhook_dispatches',
] as const;

type Privilege = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE';
const PRIVILEGES: readonly Privilege[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'];

/** What avisa_app may do on each table. Keep in step with the migrations and docs/data-model.md. */
const APP_PRIVILEGES: Record<(typeof TABLES)[number] | '_prisma_migrations', Privilege[]> = {
  _prisma_migrations: [],
  admin_audit_log: ['SELECT', 'INSERT'],
  institutions: ['SELECT', 'INSERT', 'UPDATE'],
  systems: ['SELECT', 'INSERT', 'UPDATE'],
  system_api_keys: ['SELECT', 'INSERT', 'UPDATE'],
  sms_senders: ['SELECT', 'INSERT', 'UPDATE'],
  sms_usage_daily: ['SELECT', 'INSERT', 'UPDATE'],
  system_sms_senders: ['SELECT', 'INSERT', 'DELETE'],
  email_senders: ['SELECT', 'INSERT', 'UPDATE'],
  email_bounces: ['SELECT', 'INSERT'],
  email_suppressions: ['SELECT', 'INSERT', 'UPDATE'],
  // Plus UPDATE on read_at and deleted_at only (column privileges): the content stays as stored.
  inbox_items: ['SELECT', 'INSERT'],
  templates: ['SELECT', 'INSERT', 'UPDATE'],
  template_versions: ['SELECT', 'INSERT'],
  notifications: ['SELECT', 'INSERT'],
  notification_contents: ['SELECT', 'INSERT', 'DELETE'],
  deliveries: ['SELECT', 'INSERT', 'UPDATE'],
  delivery_events: ['SELECT', 'INSERT'],
  webhook_dispatches: ['SELECT', 'INSERT', 'UPDATE'],
  webhook_attempts: ['SELECT', 'INSERT'],
  email_send_slots: ['SELECT', 'INSERT', 'DELETE'],
  email_rate_buckets: ['SELECT', 'INSERT', 'UPDATE'],
  system_webhook_secrets: ['SELECT', 'INSERT', 'UPDATE'],
  settings: ['SELECT', 'UPDATE'],
  usage_daily: ['SELECT', 'INSERT', 'UPDATE'],
  // Written only by the usage_pending_track trigger (SECURITY DEFINER).
  usage_pending: ['SELECT'],
  user_sessions: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
  seen_logout_tokens: ['SELECT', 'INSERT', 'DELETE'],
  people_lookups: ['SELECT', 'INSERT', 'DELETE'],
};

/** Any well-formed request hash (notifications_request_hash_format). */
const REQUEST_HASH = 'ab'.repeat(32);

const PG_UNIQUE_VIOLATION = '23505';
const PG_FOREIGN_KEY_VIOLATION = '23503';
const PG_CHECK_VIOLATION = '23514';
const PG_INSUFFICIENT_PRIVILEGE = '42501';

let database: TestDatabase;
let migratorUrl: string;
let deploy: PrismaRun;
let superuser: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  migratorUrl = database.roles.migratorUrl;

  deploy = await runPrisma(['migrate', 'deploy'], migratorUrl);

  superuser = new pg.Client({ connectionString: database.url });
  await superuser.connect();
  app = new pg.Client({ connectionString: database.roles.appUrl });
  await app.connect();
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await app.end().catch(() => undefined);
  await superuser.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

/** The first row of a query that must return one. */
function firstRow<T extends pg.QueryResultRow>(result: pg.QueryResult<T>): T {
  const [row] = result.rows;
  if (row === undefined) throw new Error('the query returned no row');
  return row;
}

// --- Seed helpers: they run as avisa_app, so they also prove it can do these writes. ---

async function insertSystem(): Promise<{ systemId: string; institutionId: string }> {
  const institutionId = `inst-${randomUUID()}`;
  await app.query(
    `INSERT INTO institutions (id, name, status, synced_at) VALUES ($1, 'Instituição de teste', 'active', now())`,
    [institutionId],
  );
  const name = `system-${randomUUID().slice(0, 8)}`;
  const system = await app.query<{ id: string }>(
    `INSERT INTO systems (name, display_name, institution_id, wso2_application_id)
     VALUES ($1, 'Sistema de teste', $2, $3) RETURNING id`,
    [name, institutionId, randomUUID()],
  );
  return { systemId: firstRow(system).id, institutionId };
}

async function insertNotification(systemId: string, idempotencyKey: string): Promise<string> {
  const notification = await app.query<{ id: string }>(
    `INSERT INTO notifications (system_id, idempotency_key, request_hash, recipient_phone)
     VALUES ($1, $2, '${REQUEST_HASH}', '+2399912345') RETURNING id`,
    [systemId, idempotencyKey],
  );
  return firstRow(notification).id;
}

async function insertSmsSender(): Promise<string> {
  const sender = await app.query<{ id: string }>(
    `INSERT INTO sms_senders (name) VALUES ($1) RETURNING id`,
    [`S${randomUUID().slice(0, 8)}`],
  );
  return firstRow(sender).id;
}

async function insertDeliveryWithEvent(): Promise<{ deliveryId: string; eventId: string }> {
  const { systemId } = await insertSystem();
  const notificationId = await insertNotification(systemId, randomUUID());
  const delivery = await app.query<{ id: string }>(
    `INSERT INTO deliveries (notification_id, channel, sms_sender_id) VALUES ($1, 'sms', $2) RETURNING id`,
    [notificationId, await insertSmsSender()],
  );
  const deliveryId = firstRow(delivery).id;
  const event = await app.query<{ id: string }>(
    `INSERT INTO delivery_events (delivery_id, to_status) VALUES ($1, 'queued') RETURNING id`,
    [deliveryId],
  );
  return { deliveryId, eventId: firstRow(event).id };
}

describe('migrations', () => {
  it('apply on an empty database', async () => {
    expect({ exitCode: deploy.exitCode, output: deploy.output }).toMatchObject({ exitCode: 0 });

    const migrations = await superuser.query<{ migration_name: string }>(
      `SELECT migration_name FROM _prisma_migrations
       WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`,
    );
    expect(migrations.rows.length).toBeGreaterThan(0);

    const tables = await superuser.query<{ tablename: string; tableowner: string }>(
      `SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    );
    expect(tables.rows.map((row) => row.tablename)).toEqual(
      ['_prisma_migrations', ...TABLES].sort(),
    );
    // Created by the migrator role, not by the login that ran the migration.
    expect(new Set(tables.rows.map((row) => row.tableowner))).toEqual(new Set(['avisa_migrator']));
  });

  it(
    'match prisma/schema.prisma exactly (no drift)',
    async () => {
      const diff = await runPrisma(
        [
          'migrate',
          'diff',
          '--from-config-datasource',
          '--to-schema',
          'prisma/schema.prisma',
          '--exit-code',
        ],
        migratorUrl,
      );

      expect({ exitCode: diff.exitCode, output: diff.output }).toMatchObject({ exitCode: 0 });
    },
    PRISMA_TIMEOUT_MS,
  );

  it(
    'do nothing when deployed again',
    async () => {
      const again = await runPrisma(['migrate', 'deploy'], migratorUrl);

      expect(again.exitCode).toBe(0);
      expect(again.output).toMatch(/No pending migrations/i);
    },
    PRISMA_TIMEOUT_MS,
  );
});

describe('idempotency', () => {
  it('rejects a second notification with the same key for the same system', async () => {
    const { systemId } = await insertSystem();
    await insertNotification(systemId, 'pedido-123');

    await expect(insertNotification(systemId, 'pedido-123')).rejects.toMatchObject({
      code: PG_UNIQUE_VIOLATION,
      constraint: 'notifications_system_id_idempotency_key_key',
    });
  });

  it('accepts the same key from another system', async () => {
    const first = await insertSystem();
    const second = await insertSystem();
    await insertNotification(first.systemId, 'pedido-456');

    await expect(insertNotification(second.systemId, 'pedido-456')).resolves.toEqual(
      expect.any(String),
    );
  });
});

describe('privileges of avisa_app', () => {
  it('connects as avisa_app', async () => {
    const result = await app.query<{ current_user: string }>('SELECT current_user');

    expect(firstRow(result).current_user).toBe('avisa_app');
  });

  it('has exactly the table privileges it needs', async () => {
    const { rows } = await superuser.query<{ table: string; privilege: Privilege }>(
      `SELECT t.tablename AS table, p.privilege
       FROM pg_tables t CROSS JOIN unnest($1::text[]) AS p(privilege)
       WHERE t.schemaname = 'public'
         AND has_table_privilege('avisa_app', format('public.%I', t.tablename), p.privilege)`,
      [PRIVILEGES],
    );
    const actual: Record<string, Privilege[]> = Object.fromEntries(
      Object.keys(APP_PRIVILEGES).map((table) => [table, []]),
    );
    for (const row of rows) (actual[row.table] ??= []).push(row.privilege);
    for (const table of Object.keys(actual)) actual[table]?.sort();

    const expected = Object.fromEntries(
      Object.entries(APP_PRIVILEGES).map(([table, privileges]) => [table, [...privileges].sort()]),
    );
    expect(actual).toEqual(expected);
  });

  it('can insert and read delivery events', async () => {
    const { deliveryId, eventId } = await insertDeliveryWithEvent();

    const { rows } = await app.query<{ to_status: string }>(
      'SELECT to_status FROM delivery_events WHERE id = $1 AND delivery_id = $2',
      [eventId, deliveryId],
    );
    expect(rows).toEqual([{ to_status: 'queued' }]);
  });

  it('cannot update a delivery event', async () => {
    const { eventId } = await insertDeliveryWithEvent();

    await expect(
      app.query(`UPDATE delivery_events SET to_status = 'delivered' WHERE id = $1`, [eventId]),
    ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
  });

  it('cannot delete a delivery event', async () => {
    const { eventId } = await insertDeliveryWithEvent();

    await expect(
      app.query('DELETE FROM delivery_events WHERE id = $1', [eventId]),
    ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
  });

  it('cannot change the schema', async () => {
    await expect(app.query('CREATE TABLE intruder (id int)')).rejects.toMatchObject({
      code: PG_INSUFFICIENT_PRIVILEGE,
    });
  });
});

describe('pg-boss schema', () => {
  it('is at the version the installed pg-boss needs', async () => {
    // A pg-boss upgrade that changes its schema needs a migration (npm run pgboss:sql).
    const file = new URL('../../node_modules/pg-boss/package.json', import.meta.url);
    const needed = (JSON.parse(readFileSync(file, 'utf8')) as { pgboss: { schema: number } }).pgboss
      .schema;

    const { rows } = await app.query<{ version: string }>('SELECT version FROM pgboss.version');

    expect(rows.map((row) => Number(row.version))).toEqual([needed]);
  });

  it('has one delivery queue per channel, the webhook queue, their dead letter queues and the scheduled jobs', async () => {
    const { rows } = await app.query<{ name: string }>(
      'SELECT name FROM pgboss.queue ORDER BY name',
    );

    expect(rows.map((row) => row.name)).toEqual([
      'deliver-dead',
      'deliver-email',
      'deliver-inapp',
      'deliver-sms',
      'institutions-sync',
      'retention-purge',
      'webhook',
      'webhook-dead',
    ]);
  });

  it('is not changeable by avisa_app', async () => {
    await expect(app.query('CREATE TABLE pgboss.intruder (id int)')).rejects.toMatchObject({
      code: PG_INSUFFICIENT_PRIVILEGE,
    });
    await expect(app.query('DROP TABLE pgboss.queue')).rejects.toMatchObject({
      code: PG_INSUFFICIENT_PRIVILEGE,
    });
  });
});

describe('integrity rules in the database', () => {
  it('only accepts a default SMS sender that is assigned to the system', async () => {
    const { systemId } = await insertSystem();
    const sender = await app.query<{ id: string }>(
      `INSERT INTO sms_senders (name) VALUES ($1) RETURNING id`,
      [`S${randomUUID().slice(0, 8)}`],
    );
    const senderId = firstRow(sender).id;
    const setDefault = (): Promise<unknown> =>
      app.query('UPDATE systems SET default_sms_sender_id = $1 WHERE id = $2', [
        senderId,
        systemId,
      ]);

    await expect(setDefault()).rejects.toMatchObject({ code: PG_FOREIGN_KEY_VIOLATION });

    await app.query('INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)', [
      systemId,
      senderId,
    ]);
    await expect(setDefault()).resolves.toBeDefined();
  });

  it("refuses a notification that uses another system's template", async () => {
    const owner = await insertSystem();
    const other = await insertSystem();
    const template = await app.query<{ id: string }>(
      `INSERT INTO templates (system_id, key) VALUES ($1, 'recibo') RETURNING id`,
      [owner.systemId],
    );
    const version = await app.query<{ id: string }>(
      `INSERT INTO template_versions (template_id, system_id, version, sms_text)
       VALUES ($1, $2, 1, 'Recebemos o seu pagamento.') RETURNING id`,
      [firstRow(template).id, owner.systemId],
    );

    await expect(
      app.query(
        `INSERT INTO notifications (system_id, idempotency_key, request_hash, recipient_phone, template_version_id)
         VALUES ($1, $2, '${REQUEST_HASH}', '+2399912345', $3)`,
        [other.systemId, randomUUID(), firstRow(version).id],
      ),
    ).rejects.toMatchObject({ code: PG_FOREIGN_KEY_VIOLATION });
  });

  it('refuses a notification without any recipient', async () => {
    const { systemId } = await insertSystem();

    await expect(
      app.query(
        `INSERT INTO notifications (system_id, idempotency_key, request_hash)
         VALUES ($1, $2, '${REQUEST_HASH}')`,
        [systemId, randomUUID()],
      ),
    ).rejects.toMatchObject({
      code: PG_CHECK_VIOLATION,
      constraint: 'notifications_has_recipient',
    });
  });

  it('refuses an SMS delivery without its sender', async () => {
    const { systemId } = await insertSystem();
    const notificationId = await insertNotification(systemId, randomUUID());

    await expect(
      app.query(`INSERT INTO deliveries (notification_id, channel) VALUES ($1, 'sms')`, [
        notificationId,
      ]),
    ).rejects.toMatchObject({ code: PG_CHECK_VIOLATION, constraint: 'deliveries_sms_has_sender' });
  });

  it('refuses a delivery event that does not change the status', async () => {
    const { deliveryId } = await insertDeliveryWithEvent();

    await expect(
      app.query(
        `INSERT INTO delivery_events (delivery_id, from_status, to_status) VALUES ($1, 'queued', 'queued')`,
        [deliveryId],
      ),
    ).rejects.toMatchObject({ code: PG_CHECK_VIOLATION, constraint: 'delivery_events_is_change' });
  });

  it('lets the retention purge delete content without touching the delivery record', async () => {
    const { systemId } = await insertSystem();
    const notificationId = await insertNotification(systemId, randomUUID());
    await app.query(
      `INSERT INTO deliveries (notification_id, channel, sms_sender_id) VALUES ($1, 'sms', $2)`,
      [notificationId, await insertSmsSender()],
    );
    await app.query(
      `INSERT INTO notification_contents (notification_id, sms_text, purge_after)
       VALUES ($1, 'O seu código é 123456.', now() - interval '1 day')`,
      [notificationId],
    );

    const purged = await app.query(
      'DELETE FROM notification_contents WHERE purge_after <= now() AND notification_id = $1',
      [notificationId],
    );

    expect(purged.rowCount).toBe(1);
    const remaining = await app.query(
      'SELECT 1 FROM notifications n JOIN deliveries d ON d.notification_id = n.id WHERE n.id = $1',
      [notificationId],
    );
    expect(remaining.rowCount).toBe(1);
  });
});
