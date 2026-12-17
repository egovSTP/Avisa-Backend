/**
 * Refreshing the institutions cache from the Institutions API (T4.1). Run by the
 * institutions-sync job (worker, cron) and on demand by an admin (API, CLI).
 *
 *   1. Read every page of the API first, outside any transaction. Any failure: nothing
 *      changes.
 *   2. One transaction, under an advisory lock so two refreshes never interleave:
 *      - an institution new to Avisa is inserted;
 *      - one whose name, status, codeUG or ministry changed is updated;
 *      - one that is no longer listed (the API lists active institutions only) is kept,
 *        with status inactive. Its systems stay; new systems cannot use it.
 *      Every listed institution gets synced_at = now().
 *   3. An empty list while the cache holds active institutions is refused: an outage
 *      that answers 200 with nothing must not deactivate the whole State.
 *
 * On demand, the refresh is audited (action institution.sync, counts only).
 */
import type pg from 'pg';
import { withTransaction } from '../../db/transaction.js';
import { ConflictError, ServiceUnavailableError } from '../../http/errors.js';
import type { Logger } from '../../logging/logger.js';
import type { AdminActor } from '../admin/access.js';
import { recordAudit } from '../admin/audit.js';
import { InstitutionApiError, type InstitutionSource, type SourceInstitution } from './client.js';

/** pg_try_advisory_xact_lock key: one refresh at a time across every process. */
export const INSTITUTION_SYNC_LOCK = 31_004;

export const INACTIVE = 'inactive';

/**
 * Whether a manager of this institution may use the dashboard: active, inactive
 * (deactivated by a sync, or so in Autentica), or unknown (Avisa does not have it).
 */
export function institutionStatusOf(
  institution: { status: string } | null,
): 'active' | 'inactive' | 'unknown' {
  if (institution === null) return 'unknown';
  return institution.status.toLowerCase() === INACTIVE ? 'inactive' : 'active';
}

export interface SyncResult {
  /** Institutions the API listed. */
  listed: number;
  inserted: number;
  updated: number;
  deactivated: number;
  unchanged: number;
}

export interface InstitutionSync {
  /** actor: who asked (audited); null for the scheduled job. */
  run(actor: AdminActor | null): Promise<SyncResult>;
}

interface CachedRow {
  id: string;
  name: string;
  status: string;
  code_ug: string | null;
  ministry_name: string | null;
}

function differs(cached: CachedRow, listed: SourceInstitution): boolean {
  return (
    cached.name !== listed.name ||
    cached.status !== listed.status ||
    cached.code_ug !== listed.codeUg ||
    cached.ministry_name !== listed.ministryName
  );
}

export function institutionSync(deps: {
  pool: pg.Pool;
  /** null when the Institutions API is not configured. */
  source: InstitutionSource | null;
  logger: Logger;
}): InstitutionSync {
  const { pool, source, logger } = deps;

  return {
    async run(actor) {
      if (source === null) {
        throw new ServiceUnavailableError(
          'A ligação à API de instituições não está configurada: a lista não pode ser atualizada.',
        );
      }
      let listed: SourceInstitution[];
      try {
        listed = await source.listAll();
      } catch (error) {
        if (error instanceof InstitutionApiError) {
          logger.warn('institutions sync: the Institutions API could not be read', {
            alert: 'institutions-sync',
            reason: error.reason,
          });
          throw new ServiceUnavailableError(
            'A API de instituições não respondeu como esperado. Nada foi alterado; tente mais tarde.',
            { cause: error },
          );
        }
        throw error;
      }

      const result = await withTransaction(pool, async (client) => {
        const locked = await client.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_xact_lock($1) AS locked',
          [INSTITUTION_SYNC_LOCK],
        );
        if (locked.rows[0]?.locked !== true) {
          throw new ConflictError('Já está a decorrer uma atualização da lista de instituições.');
        }
        const { rows } = await client.query<CachedRow>(
          'SELECT id, name, status, code_ug, ministry_name FROM institutions FOR UPDATE',
        );
        const cached = new Map(rows.map((row) => [row.id, row]));
        const activeCached = rows.filter((row) => row.status !== INACTIVE).length;
        if (listed.length === 0 && activeCached > 0) {
          logger.warn('institutions sync: the API listed no institution; nothing changed', {
            alert: 'institutions-sync',
            cachedActive: activeCached,
          });
          throw new ServiceUnavailableError(
            'A API de instituições devolveu uma lista vazia. Nada foi alterado; tente mais tarde.',
          );
        }

        const counts: SyncResult = {
          listed: listed.length,
          inserted: 0,
          updated: 0,
          deactivated: 0,
          unchanged: 0,
        };
        for (const institution of listed) {
          const before = cached.get(institution.id);
          if (before === undefined) counts.inserted += 1;
          else if (differs(before, institution)) counts.updated += 1;
          else counts.unchanged += 1;
        }
        if (listed.length > 0) {
          await client.query(
            `INSERT INTO institutions (id, name, status, code_ug, ministry_name, synced_at)
             SELECT *, now() FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
             ON CONFLICT (id) DO UPDATE
               SET name = excluded.name, status = excluded.status, code_ug = excluded.code_ug,
                   ministry_name = excluded.ministry_name, synced_at = excluded.synced_at,
                   updated_at = CASE
                     WHEN (institutions.name, institutions.status, institutions.code_ug,
                           institutions.ministry_name)
                          IS DISTINCT FROM (excluded.name, excluded.status, excluded.code_ug,
                                            excluded.ministry_name)
                     THEN now() ELSE institutions.updated_at END`,
            [
              listed.map((i) => i.id),
              listed.map((i) => i.name),
              listed.map((i) => i.status),
              listed.map((i) => i.codeUg),
              listed.map((i) => i.ministryName),
            ],
          );
        }
        const gone = await client.query(
          `UPDATE institutions SET status = $2, updated_at = now()
            WHERE status <> $2 AND NOT (id = ANY($1::text[]))`,
          [listed.map((i) => i.id), INACTIVE],
        );
        counts.deactivated = gone.rowCount ?? 0;

        if (actor !== null) {
          await recordAudit(client, actor, {
            action: 'institution.sync',
            targetType: 'institution',
            targetId: null,
            institutionId: null,
            diff: { ...counts },
          });
        }
        return counts;
      });

      logger.info('institutions synced', { ...result, by: actor === null ? 'job' : actor.profile });
      return result;
    },
  };
}
