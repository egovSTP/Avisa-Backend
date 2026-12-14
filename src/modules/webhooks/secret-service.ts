/**
 * Issuing, rotating, listing and revoking a system's webhook signing secrets (T1.6,
 * ADR 0005). Used by the CLI (src/cli/webhook-secrets.ts) until the admin API (T4.1)
 * exposes the same operations.
 *
 * Every secret not yet expired signs, so a rotation never breaks a receiver: the new
 * secret starts signing at once, and the old one keeps signing for a grace period while
 * the system switches. At most two secrets sign at a time.
 */
import type pg from 'pg';
import { withTransaction } from '../../db/transaction.js';
import { ConflictError, NotFoundError, ValidationError } from '../../http/errors.js';
import { encryptSecret, generateSecret, type MasterKey } from './secrets.js';

export interface WebhookSecretSummary {
  prefix: string;
  createdAt: Date;
  expiresAt: Date | null;
}

export interface IssuedWebhookSecret extends WebhookSecretSummary {
  /** The secret itself. Shown once: Avisa keeps it encrypted and never shows it again. */
  secret: string;
  systemName: string;
}

interface SystemRow {
  id: string;
  name: string;
  status: 'active' | 'suspended' | 'retired';
}

interface SecretRow {
  prefix: string;
  created_at: Date;
  expires_at: Date | null;
}

const summary = (row: SecretRow): WebhookSecretSummary => ({
  prefix: row.prefix,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
});

/** Grace periods the CLI accepts, in hours. */
export const MAX_GRACE_HOURS = 720;

/** Runs in the transaction of an issue or rotation, after the new secret is written. */
export type AfterWrite = (client: pg.PoolClient, issued: IssuedWebhookSecret) => Promise<void>;

export function webhookSecretService(pool: pg.Pool, masterKey: MasterKey | undefined) {
  function key(): MasterKey {
    if (masterKey === undefined) {
      throw new ConflictError(
        'WEBHOOK_SECRETS_KEY não está definida: sem ela não é possível guardar segredos.',
      );
    }
    return masterKey;
  }

  /** Locks the system row, so two rotations of one system never interleave. */
  async function lockSystem(client: pg.PoolClient, name: string): Promise<SystemRow> {
    const { rows } = await client.query<SystemRow>(
      'SELECT id, name, status FROM systems WHERE name = $1 FOR UPDATE',
      [name],
    );
    const system = rows[0];
    if (system === undefined) throw new NotFoundError(`Não existe nenhum sistema "${name}".`);
    if (system.status === 'retired') {
      throw new ConflictError(
        `O sistema "${system.name}" foi retirado: não recebe segredos novos.`,
      );
    }
    return system;
  }

  async function insert(client: pg.PoolClient, system: SystemRow): Promise<IssuedWebhookSecret> {
    const generated = generateSecret();
    const { encrypted } = encryptSecret(key(), system.id, generated.secret);
    const { rows } = await client.query<SecretRow>(
      `INSERT INTO system_webhook_secrets (system_id, prefix, encrypted) VALUES ($1, $2, $3)
       RETURNING prefix, created_at, expires_at`,
      [system.id, generated.prefix, encrypted],
    );
    const row = rows[0];
    if (row === undefined) throw new Error('INSERT INTO system_webhook_secrets returned no row');
    return { ...summary(row), secret: generated.secret, systemName: system.name };
  }

  return {
    /**
     * The system's first secret; refused if it already has one (use rotate). afterWrite
     * runs in the same transaction (the admin API's audit row).
     */
    async issue(systemName: string, afterWrite?: AfterWrite): Promise<IssuedWebhookSecret> {
      key();
      return withTransaction(pool, async (client) => {
        const system = await lockSystem(client, systemName);
        const { rows } = await client.query(
          `SELECT 1 FROM system_webhook_secrets
            WHERE system_id = $1 AND (expires_at IS NULL OR expires_at > now())`,
          [system.id],
        );
        if (rows.length > 0) {
          throw new ConflictError(
            `O sistema "${system.name}" já tem um segredo ativo: para o substituir, use rotate.`,
          );
        }
        const issued = await insert(client, system);
        await afterWrite?.(client, issued);
        return issued;
      });
    },

    /**
     * A new secret. The current one keeps signing for graceHours (0: stops at once); one
     * already on its way out stops now, so at most two sign.
     */
    async rotate(
      systemName: string,
      graceHours: number,
      afterWrite?: AfterWrite,
    ): Promise<IssuedWebhookSecret> {
      if (!Number.isInteger(graceHours) || graceHours < 0 || graceHours > MAX_GRACE_HOURS) {
        throw new ValidationError([
          {
            pointer: '/graceHours',
            detail: `Indique um número inteiro de horas entre 0 e ${String(MAX_GRACE_HOURS)}.`,
          },
        ]);
      }
      key();
      return withTransaction(pool, async (client) => {
        const system = await lockSystem(client, systemName);
        await client.query(
          `UPDATE system_webhook_secrets SET expires_at = GREATEST(now(), created_at)
            WHERE system_id = $1 AND expires_at > now()`,
          [system.id],
        );
        await client.query(
          `UPDATE system_webhook_secrets
              SET expires_at = GREATEST(now() + make_interval(hours => $2), created_at)
            WHERE system_id = $1 AND expires_at IS NULL`,
          [system.id, graceHours],
        );
        const issued = await insert(client, system);
        await afterWrite?.(client, issued);
        return issued;
      });
    },

    async list(systemName: string): Promise<WebhookSecretSummary[]> {
      const { rows: systems } = await pool.query<{ id: string }>(
        'SELECT id FROM systems WHERE name = $1',
        [systemName],
      );
      const system = systems[0];
      if (system === undefined)
        throw new NotFoundError(`Não existe nenhum sistema "${systemName}".`);
      const { rows } = await pool.query<SecretRow>(
        `SELECT prefix, created_at, expires_at FROM system_webhook_secrets
          WHERE system_id = $1 ORDER BY created_at DESC, id DESC`,
        [system.id],
      );
      return rows.map(summary);
    },

    /** Stops a secret signing now, e.g. if it leaked. */
    async revoke(prefix: string): Promise<void> {
      const { rowCount } = await pool.query(
        `UPDATE system_webhook_secrets SET expires_at = GREATEST(now(), created_at)
          WHERE prefix = $1 AND (expires_at IS NULL OR expires_at > now())`,
        [prefix],
      );
      if (rowCount !== 1) {
        throw new NotFoundError(`Não existe nenhum segredo ativo com o prefixo "${prefix}".`);
      }
    },
  };
}

export type WebhookSecretService = ReturnType<typeof webhookSecretService>;
