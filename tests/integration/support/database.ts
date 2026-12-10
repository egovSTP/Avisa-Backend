/**
 * A real PostgreSQL for integration tests, from one of two sources:
 *
 * - TEST_DATABASE_URL set: an existing server, such as a CI service container or the
 *   local infra (npm run infra:up). The URL must be for a role that can create and drop
 *   databases (the postgres superuser in both cases).
 * - otherwise: a PostgreSQL 19 container started with Testcontainers (needs Docker).
 *
 * Either way each test file gets its own new database, dropped at the end, so files can
 * run in parallel and never see each other's data.
 *
 * With { avisaRoles: true } the database is also set up like the real one: owned by
 * avisa_migrator, with infra/postgres/sql/database-setup.sql applied, and two login
 * roles for this file only that act as avisa_migrator and avisa_app. Tests then run
 * migrations and queries with exactly the privileges production has.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';

/** Keep in step with infra/docker-compose.yml and the CI service container. */
export const POSTGRES_IMAGE = 'postgres:19';

/** Starting a container can take longer than one test's timeout. */
export const DATABASE_SETUP_TIMEOUT_MS = 120_000;

/** Shared with infra/postgres/init/10-avisa-roles.sh. */
const DATABASE_SETUP_SQL = new URL(
  '../../../infra/postgres/sql/database-setup.sql',
  import.meta.url,
);

export interface AvisaRoleUrls {
  /** This file's database as avisa_migrator: for migrations. */
  migratorUrl: string;
  /** This file's database as avisa_app: what the API and the workers get. */
  appUrl: string;
}

export interface TestDatabaseOptions {
  /** Set up avisa_migrator and avisa_app as in production (see the file comment). */
  avisaRoles?: boolean;
}

export interface TestDatabase {
  /** Connection URL of this file's own database (superuser). */
  url: string;
  /** Present when started with { avisaRoles: true }. */
  roles?: AvisaRoleUrls;
  /** Where the server came from, for test output. */
  source: 'TEST_DATABASE_URL' | 'testcontainers';
  /** Makes the database unreachable: drops it, ending every open connection. */
  takeDown(): Promise<void>;
  /** Drops the database (if still there) and stops the container (if one was started). */
  stop(): Promise<void>;
}

function withDatabase(serverUrl: string, database: string): string {
  const url = new URL(serverUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

function withCredentials(databaseUrl: string, user: string, password: string): string {
  const url = new URL(databaseUrl);
  url.username = user;
  url.password = password;
  return url.toString();
}

const GROUP_ROLES = ['avisa_migrator', 'avisa_app'] as const;

/**
 * Creates the two group roles if the server does not have them yet (a fresh container
 * or a CI service container; the local infra already has them), sets up the database
 * like production, and creates one login role per group role for this database only.
 * ALTER ROLE ... SET role makes each login act as its group role from the start, so
 * objects the migrator creates are owned by avisa_migrator, as in production.
 * Returns the names of the login roles, to drop at the end.
 */
async function setUpAvisaRoles(
  databaseUrl: string,
  database: string,
): Promise<{ urls: AvisaRoleUrls; logins: string[] }> {
  const setupSql = await readFile(DATABASE_SETUP_SQL, 'utf8');
  const logins = { avisa_migrator: `${database}_migrator`, avisa_app: `${database}_app` };
  const passwords = { avisa_migrator: randomHex(), avisa_app: randomHex() };

  await admin(databaseUrl, async (client) => {
    for (const role of GROUP_ROLES) {
      // Test files can run at once against one server: tolerate losing the race.
      await client.query(`DO $$ BEGIN
        CREATE ROLE ${role} NOLOGIN;
      EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
      END $$`);
    }
    await client.query(`ALTER DATABASE ${database} OWNER TO avisa_migrator`);
    await client.query(setupSql);
    for (const role of GROUP_ROLES) {
      const login = logins[role];
      await client.query(`CREATE ROLE ${login} LOGIN PASSWORD '${passwords[role]}'`);
      await client.query(`GRANT ${role} TO ${login}`);
      await client.query(`ALTER ROLE ${login} SET role = '${role}'`);
    }
  });

  return {
    urls: {
      migratorUrl: withCredentials(databaseUrl, logins.avisa_migrator, passwords.avisa_migrator),
      appUrl: withCredentials(databaseUrl, logins.avisa_app, passwords.avisa_app),
    },
    logins: Object.values(logins),
  };
}

/** Hex only, so it is safe to put in SQL and in a URL as it is. */
function randomHex(): string {
  return randomBytes(16).toString('hex');
}

async function admin<T>(serverUrl: string, run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: serverUrl });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

export async function startTestDatabase(options: TestDatabaseOptions = {}): Promise<TestDatabase> {
  const external = process.env.TEST_DATABASE_URL?.trim();
  let container: StartedPostgreSqlContainer | undefined;
  let serverUrl: string;

  if (external !== undefined && external !== '') {
    serverUrl = external;
  } else {
    container = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
    serverUrl = container.getConnectionUri();
  }

  const name = `avisa_test_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  await admin(serverUrl, (client) => client.query(`CREATE DATABASE ${name}`));

  const url = withDatabase(serverUrl, name);
  const roles = options.avisaRoles === true ? await setUpAvisaRoles(url, name) : undefined;

  const drop = (): Promise<unknown> =>
    admin(serverUrl, async (client) => {
      await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      for (const login of roles?.logins ?? []) {
        await client.query(`DROP ROLE IF EXISTS ${login}`);
      }
    });

  return {
    url,
    ...(roles === undefined ? {} : { roles: roles.urls }),
    source: container === undefined ? 'TEST_DATABASE_URL' : 'testcontainers',
    takeDown: async () => {
      await drop();
    },
    stop: async () => {
      try {
        await drop();
      } finally {
        await container?.stop();
      }
    },
  };
}
