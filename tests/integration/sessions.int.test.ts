/**
 * pgSessionRepository (T5.1, ADR 0006) against a real PostgreSQL set up like
 * production: migrations by avisa_migrator, queries by avisa_app.
 */
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import {
  pgSessionRepository,
  type NewSession,
  type SessionRepository,
} from '../../src/modules/auth/repository.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

let database: TestDatabase;
let superuser: pg.Client;
let appPool: pg.Pool;
let sessions: SessionRepository;

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);
  superuser = new pg.Client({ connectionString: database.url });
  await superuser.connect();
  appPool = new pg.Pool({ connectionString: database.roles.appUrl, max: 4 });
  sessions = pgSessionRepository(appPool, { idleMinutes: 30, absoluteMinutes: 600 });
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await appPool.end().catch(() => undefined);
  await superuser.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

function newSession(overrides: Partial<NewSession> = {}): NewSession {
  return {
    id: createHash('sha256').update(randomBytes(32)).digest('hex'),
    sub: 'user-1',
    name: 'Ana Costa',
    email: 'ana.costa@inic.gov.st',
    roles: ['avisa-admin'],
    institutionId: 'inst-financas',
    institutionName: 'Ministério das Finanças',
    sid: `sid-${randomBytes(4).toString('hex')}`,
    idToken: 'id-token',
    ...overrides,
  };
}

/**
 * Moves a session's clock back, as if time had passed: idle (both timestamps, so it was
 * last seen long ago) or absolute (created long ago, seen just now).
 */
async function age(id: string, kind: 'idle' | 'absolute', minutes: number): Promise<void> {
  await superuser.query(
    kind === 'idle'
      ? `UPDATE user_sessions SET created_at = created_at - make_interval(mins => $2),
           last_seen_at = last_seen_at - make_interval(mins => $2) WHERE id = $1`
      : `UPDATE user_sessions SET created_at = created_at - make_interval(mins => $2) WHERE id = $1`,
    [id, minutes],
  );
}

describe('pgSessionRepository', () => {
  it('stores a session and touches it', async () => {
    const session = newSession();
    await sessions.insert(session);
    const touched = await sessions.touch(session.id);
    expect(touched).toMatchObject({ ...session });
    expect(touched?.createdAt).toBeInstanceOf(Date);
  });

  it('ends a session idle for longer than the idle timeout, and deletes it', async () => {
    const session = newSession();
    await sessions.insert(session);
    await age(session.id, 'idle', 31);
    expect(await sessions.touch(session.id)).toBeUndefined();
    expect(await sessions.find(session.id)).toBeUndefined();
  });

  it('ends a session older than the absolute timeout, even when active', async () => {
    const session = newSession();
    await sessions.insert(session);
    await age(session.id, 'absolute', 601);
    expect(await sessions.touch(session.id)).toBeUndefined();
  });

  it('finds sessions by sid (and sub), or by sub alone', async () => {
    const a = newSession({ sub: 'user-m', sid: 'sid-m1' });
    const b = newSession({ sub: 'user-m', sid: 'sid-m2' });
    await sessions.insert(a);
    await sessions.insert(b);
    expect((await sessions.matching({ sid: 'sid-m1' })).map((s) => s.id)).toEqual([a.id]);
    expect(await sessions.matching({ sid: 'sid-m1', sub: 'someone-else' })).toEqual([]);
    expect((await sessions.matching({ sub: 'user-m' })).map((s) => s.id).sort()).toEqual(
      [a.id, b.id].sort(),
    );
    expect(await sessions.delete([a.id, b.id])).toBe(2);
  });

  it('remembers a logout token once, across concurrent deliveries', async () => {
    const until = new Date(Date.now() + 60_000);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => sessions.rememberLogoutToken('iss jti-1', until)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('purges expired sessions and logout tokens', async () => {
    const live = newSession();
    const idle = newSession();
    await sessions.insert(live);
    await sessions.insert(idle);
    await age(idle.id, 'idle', 45);
    await sessions.rememberLogoutToken('iss old', new Date(Date.now() - 1_000));

    expect(await sessions.purgeExpired()).toBeGreaterThanOrEqual(1);
    expect(await sessions.find(live.id)).toBeDefined();
    expect(await sessions.find(idle.id)).toBeUndefined();
    expect(await sessions.rememberLogoutToken('iss old', new Date(Date.now() + 1_000))).toBe(true);
  });

  it('refuses a raw cookie value as id (CHECK)', async () => {
    await expect(
      sessions.insert(newSession({ id: randomBytes(32).toString('base64url') })),
    ).rejects.toMatchObject({
      code: '23514',
    });
  });
});
