/**
 * Seeds the SMS Sender IDs Avisa has Unitel accounts for (UNITEL_SENDERS), for
 * development and staging, until the admin API (T4.1) manages senders. Optionally
 * assigns them to one system, and makes the first its default if it has none.
 *
 * Adds only: an existing sender, assignment or default is left as it is.
 */
import type pg from 'pg';
import { withTransaction } from '../../db/transaction.js';

export type SeedOutcome = 'created' | 'exists';

export interface SenderSeedResult {
  senders: Record<string, SeedOutcome>;
  /** With a system: the senders newly assigned to it, and its default once seeded. */
  assigned?: string[];
  defaultSender?: string | null;
}

export async function seedSmsSenders(
  pool: pg.Pool,
  names: readonly string[],
  systemId?: string,
): Promise<SenderSeedResult> {
  return withTransaction(pool, async (client) => {
    const senders: Record<string, SeedOutcome> = {};
    const ids: string[] = [];
    for (const name of names) {
      const inserted = await client.query<{ id: string }>(
        'INSERT INTO sms_senders (name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING id',
        [name],
      );
      const id =
        inserted.rows[0]?.id ??
        (await client.query<{ id: string }>('SELECT id FROM sms_senders WHERE name = $1', [name]))
          .rows[0]?.id;
      if (id === undefined) throw new Error(`sms sender ${name} neither inserted nor found`);
      senders[name] = inserted.rowCount === 1 ? 'created' : 'exists';
      ids.push(id);
    }
    if (systemId === undefined) return { senders };

    const assigned: string[] = [];
    for (const [index, id] of ids.entries()) {
      const result = await client.query(
        `INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [systemId, id],
      );
      if (result.rowCount === 1) assigned.push(names[index] ?? id);
    }
    const firstId = ids[0];
    if (firstId !== undefined) {
      await client.query(
        `UPDATE systems SET default_sms_sender_id = $2
          WHERE id = $1 AND default_sms_sender_id IS NULL`,
        [systemId, firstId],
      );
    }
    const { rows } = await client.query<{ name: string | null }>(
      `SELECT s.name FROM systems y LEFT JOIN sms_senders s ON s.id = y.default_sms_sender_id
        WHERE y.id = $1`,
      [systemId],
    );
    return { senders, assigned, defaultSender: rows[0]?.name ?? null };
  });
}
