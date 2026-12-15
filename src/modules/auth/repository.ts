/**
 * user_sessions and seen_logout_tokens (T5.1, ADR 0006).
 *
 * Keys are the SHA-256 of the cookie value (src/auth/session-cookies.ts sessionKey); the
 * cookie value itself never reaches the database or the logs. Idle and absolute
 * timeouts are enforced here, in SQL, on every lookup.
 */
import type pg from 'pg';

export interface SessionRecord {
  /** SHA-256 of the cookie value. */
  id: string;
  sub: string;
  name: string | null;
  email: string | null;
  roles: string[];
  institutionId: string | null;
  institutionName: string | null;
  sid: string | null;
  idToken: string;
  createdAt: Date;
  lastSeenAt: Date;
}

export type NewSession = Omit<SessionRecord, 'createdAt' | 'lastSeenAt'>;

export interface SessionTimeouts {
  idleMinutes: number;
  absoluteMinutes: number;
}

/** Which sessions a back-channel logout token ends. */
export type LogoutTarget = { sid: string; sub?: string } | { sid?: undefined; sub: string };

export interface SessionRepository {
  insert(session: NewSession): Promise<void>;
  /**
   * The live session with this key, after refreshing last_seen_at; undefined when there
   * is none or it has expired (an expired row is deleted on the spot).
   */
  touch(id: string): Promise<SessionRecord | undefined>;
  /** The session with this key, expired or not, without refreshing it (logout). */
  find(id: string): Promise<SessionRecord | undefined>;
  /** Deletes sessions; returns how many rows went. */
  delete(ids: readonly string[]): Promise<number>;
  /** Sessions with the token's sid (and its sub, when it has one), or all of its sub. */
  matching(target: LogoutTarget): Promise<SessionRecord[]>;
  /**
   * Records a logout token as seen until `until`; false when it was already recorded (a
   * replay). Atomic across API instances.
   */
  rememberLogoutToken(key: string, until: Date): Promise<boolean>;
  /** Deletes expired sessions and logout-token entries; returns how many sessions went. */
  purgeExpired(): Promise<number>;
}

const COLUMNS = `id, sub, name, email, coalesce(roles, '{}') AS roles,
  institution_id AS "institutionId", institution_name AS "institutionName", sid,
  id_token AS "idToken", created_at AS "createdAt", last_seen_at AS "lastSeenAt"`;

function checkMinutes(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('invalid session timeout');
  return value;
}

export function pgSessionRepository(
  pool: Pick<pg.Pool, 'query'>,
  timeouts: SessionTimeouts,
): SessionRepository {
  const idle = checkMinutes(timeouts.idleMinutes);
  const absolute = checkMinutes(timeouts.absoluteMinutes);

  return {
    async insert(session) {
      await pool.query(
        `INSERT INTO user_sessions
           (id, sub, name, email, roles, institution_id, institution_name, sid, id_token)
         VALUES ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9)`,
        [
          session.id,
          session.sub,
          session.name,
          session.email,
          session.roles,
          session.institutionId,
          session.institutionName,
          session.sid,
          session.idToken,
        ],
      );
    },

    async touch(id) {
      const touched = await pool.query<SessionRecord>(
        `UPDATE user_sessions SET last_seen_at = now()
          WHERE id = $1
            AND last_seen_at > now() - make_interval(mins => $2)
            AND created_at > now() - make_interval(mins => $3)
          RETURNING ${COLUMNS}`,
        [id, idle, absolute],
      );
      const session = touched.rows[0];
      if (session !== undefined) return session;
      // Absent or expired: an expired row must not linger.
      await pool.query('DELETE FROM user_sessions WHERE id = $1', [id]);
      return undefined;
    },

    async find(id) {
      const result = await pool.query<SessionRecord>(
        `SELECT ${COLUMNS} FROM user_sessions WHERE id = $1`,
        [id],
      );
      return result.rows[0];
    },

    async delete(ids) {
      if (ids.length === 0) return 0;
      const result = await pool.query('DELETE FROM user_sessions WHERE id = ANY($1::text[])', [
        [...ids],
      ]);
      return result.rowCount ?? 0;
    },

    async matching(target) {
      const result =
        target.sid === undefined
          ? await pool.query<SessionRecord>(`SELECT ${COLUMNS} FROM user_sessions WHERE sub = $1`, [
              target.sub,
            ])
          : await pool.query<SessionRecord>(
              `SELECT ${COLUMNS} FROM user_sessions
                WHERE sid = $1 AND ($2::text IS NULL OR sub = $2)`,
              [target.sid, target.sub ?? null],
            );
      return result.rows;
    },

    async rememberLogoutToken(key, until) {
      const inserted = await pool.query(
        `INSERT INTO seen_logout_tokens (key, expires_at) VALUES ($1, $2)
         ON CONFLICT (key) DO NOTHING`,
        [key, until],
      );
      return inserted.rowCount === 1;
    },

    async purgeExpired() {
      await pool.query('DELETE FROM seen_logout_tokens WHERE expires_at < now()');
      const result = await pool.query(
        `DELETE FROM user_sessions
          WHERE last_seen_at <= now() - make_interval(mins => $1)
             OR created_at <= now() - make_interval(mins => $2)`,
        [idle, absolute],
      );
      return result.rowCount ?? 0;
    },
  };
}
