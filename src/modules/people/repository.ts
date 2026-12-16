/**
 * people_lookups (T9.1): one row per lookup by e-mail, for the per-person rate limit. Who
 * asked and when; never the address. Counted in the database, so the limit holds across
 * API instances.
 */
import type pg from 'pg';
import { withTransaction } from '../../db/transaction.js';

/** Advisory lock namespace: one lookup count per person at a time. */
export const PEOPLE_LOOKUP_LOCK = 31_007;
/** The limit's window: an hour, sliding. */
export const LOOKUP_WINDOW_SECONDS = 3_600;

export type LookupAllowance = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/**
 * Records a lookup by this person if they have made fewer than `limit` in the last hour;
 * otherwise records nothing and says when the oldest one leaves the window. Their rows
 * older than the window are deleted on the way.
 */
export async function recordLookup(
  pool: pg.Pool,
  actorSub: string,
  limit: number,
): Promise<LookupAllowance> {
  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
      PEOPLE_LOOKUP_LOCK,
      actorSub,
    ]);
    await client.query(
      `DELETE FROM people_lookups
        WHERE actor_sub = $1 AND occurred_at <= now() - make_interval(secs => $2)`,
      [actorSub, LOOKUP_WINDOW_SECONDS],
    );
    const { rows } = await client.query<{ n: number; oldest: Date | null }>(
      'SELECT count(*)::int AS n, min(occurred_at) AS oldest FROM people_lookups WHERE actor_sub = $1',
      [actorSub],
    );
    const { n = 0, oldest = null } = rows[0] ?? {};
    if (n >= limit) {
      const freeAt = (oldest?.getTime() ?? Date.now()) + LOOKUP_WINDOW_SECONDS * 1_000;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((freeAt - Date.now()) / 1_000)),
      };
    }
    await client.query('INSERT INTO people_lookups (actor_sub) VALUES ($1)', [actorSub]);
    return { allowed: true };
  });
}
