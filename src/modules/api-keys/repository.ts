/**
 * System API keys in PostgreSQL (system_api_keys, ADR 0004).
 *
 * Plain SQL on the shared pool for now: the Prisma runtime client is not installed yet
 * (see prisma/schema.prisma). When it is, this moves to a Prisma repository in src/db
 * behind the same interfaces.
 */
import type { Queryable } from '../../db/transaction.js';

export type SystemStatus = 'active' | 'suspended' | 'retired';

export interface SystemRecord {
  id: string;
  name: string;
  institutionId: string;
  status: SystemStatus;
  /** The clientId of the system's Keycloak client in Autentica (T6.2), if set. */
  autenticaClientId: string | null;
}

/** A stored key found by its hash, with its system. */
export interface ApiKeyMatch {
  keyId: string;
  prefix: string;
  expiresAt: Date | null;
  revokedAt: Date | null;
  system: SystemRecord;
}

/** What the authentication middleware needs. */
export interface ApiKeyLookup {
  findByHash(hash: string): Promise<ApiKeyMatch | null>;
  /** Records the use; writes at most once a minute per key. */
  markUsed(keyId: string): Promise<void>;
}

export interface ApiKeySummary {
  id: string;
  prefix: string;
  label: string;
  createdAt: Date;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

export interface NewApiKey {
  systemId: string;
  prefix: string;
  hash: string;
  label: string;
  expiresAt: Date | null;
}

/** Issuing and revoking: the CLI now, the admin API (T4.1) later. */
export interface ApiKeyRepository extends ApiKeyLookup {
  findSystemByName(name: string): Promise<SystemRecord | null>;
  insert(key: NewApiKey): Promise<ApiKeySummary>;
  listForSystem(systemId: string): Promise<ApiKeySummary[]>;
  /** Revokes an active key; false when there is no active key with that prefix. */
  revoke(prefix: string): Promise<boolean>;
}

interface SystemRow {
  id: string;
  name: string;
  institution_id: string;
  status: SystemStatus;
  autentica_client_id: string | null;
}

interface KeyRow {
  id: string;
  prefix: string;
  label: string;
  created_at: Date;
  expires_at: Date | null;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

interface MatchRow {
  key_id: string;
  prefix: string;
  expires_at: Date | null;
  revoked_at: Date | null;
  system_id: string;
  system_name: string;
  institution_id: string;
  status: SystemStatus;
  autentica_client_id: string | null;
}

const KEY_COLUMNS = 'id, prefix, label, created_at, expires_at, last_used_at, revoked_at';

function toSummary(row: KeyRow): ApiKeySummary {
  return {
    id: row.id,
    prefix: row.prefix,
    label: row.label,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

/** On the pool, or on a transaction's client (the admin API audits in the same transaction). */
export function pgApiKeyRepository(pool: Queryable): ApiKeyRepository {
  return {
    async findByHash(hash) {
      const { rows } = await pool.query<MatchRow>(
        `SELECT k.id AS key_id, k.prefix, k.expires_at, k.revoked_at,
                s.id AS system_id, s.name AS system_name, s.institution_id, s.status,
                s.autentica_client_id
           FROM system_api_keys k JOIN systems s ON s.id = k.system_id
          WHERE k.key_hash = $1`,
        [hash],
      );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        keyId: row.key_id,
        prefix: row.prefix,
        expiresAt: row.expires_at,
        revokedAt: row.revoked_at,
        system: {
          id: row.system_id,
          name: row.system_name,
          institutionId: row.institution_id,
          status: row.status,
          autenticaClientId: row.autentica_client_id,
        },
      };
    },

    async markUsed(keyId) {
      await pool.query(
        `UPDATE system_api_keys SET last_used_at = now()
          WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
        [keyId],
      );
    },

    async findSystemByName(name) {
      const { rows } = await pool.query<SystemRow>(
        'SELECT id, name, institution_id, status, autentica_client_id FROM systems WHERE name = $1',
        [name],
      );
      const row = rows[0];
      return row === undefined
        ? null
        : {
            id: row.id,
            name: row.name,
            institutionId: row.institution_id,
            status: row.status,
            autenticaClientId: row.autentica_client_id,
          };
    },

    async insert(key) {
      const { rows } = await pool.query<KeyRow>(
        `INSERT INTO system_api_keys (system_id, prefix, key_hash, label, expires_at)
         VALUES ($1, $2, $3, $4, $5) RETURNING ${KEY_COLUMNS}`,
        [key.systemId, key.prefix, key.hash, key.label, key.expiresAt],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('INSERT INTO system_api_keys returned no row');
      return toSummary(row);
    },

    async listForSystem(systemId) {
      const { rows } = await pool.query<KeyRow>(
        `SELECT ${KEY_COLUMNS} FROM system_api_keys WHERE system_id = $1 ORDER BY created_at DESC`,
        [systemId],
      );
      return rows.map(toSummary);
    },

    async revoke(prefix) {
      const result = await pool.query(
        'UPDATE system_api_keys SET revoked_at = now() WHERE prefix = $1 AND revoked_at IS NULL',
        [prefix],
      );
      return result.rowCount === 1;
    },
  };
}
