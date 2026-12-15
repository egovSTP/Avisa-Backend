/**
 * Writing systems through the admin API and the admin CLI (T4.1). Admins only: managers
 * read their own systems but change none of their settings (senders, limits, keys).
 * Every write and its audit row commit together.
 *
 * Rules beyond the schema:
 * - the institution must be in the cache and not inactive;
 * - the e-mail sender override must exist and be active;
 * - the default SMS sender must be assigned to the system and active;
 * - the institutions granted for groups (T6.2) must be in the cache, newly granted ones
 *   active, and never the system's own institution;
 * - retired is final.
 */
import type pg from 'pg';
import type { Queryable } from '../../db/transaction.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  type FieldError,
} from '../../http/errors.js';
import type { AdminActor } from '../admin/access.js';
import { ALL_INSTITUTIONS, isAdmin } from '../admin/access.js';
import { auditedWrite, changes, recordAudit } from '../admin/audit.js';
import { pgApiKeyRepository, type ApiKeySummary } from '../api-keys/repository.js';
import { apiKeyService, type IssuedApiKey } from '../api-keys/service.js';
import { INACTIVE } from '../institutions/sync.js';
import type {
  IssuedWebhookSecret,
  WebhookSecretService,
  WebhookSecretSummary,
} from '../webhooks/secret-service.js';
import {
  findSystem,
  lockSystemFields,
  SYSTEM_COLUMNS,
  type SystemFields,
  type SystemRecord,
} from './repository.js';

const PG_UNIQUE_VIOLATION = '23505';

export type SystemPatch = Partial<SystemFields>;

export interface NewSystem extends Partial<Omit<SystemFields, 'status' | 'defaultSmsSenderId'>> {
  name: string;
  displayName: string;
  institutionId: string;
}

function field(pointer: string, detail: string): FieldError {
  return { location: 'body', pointer, detail };
}

function requireAdmin(actor: AdminActor): void {
  if (!isAdmin(actor)) {
    throw new ForbiddenError('Esta operação está reservada aos administradores do Avisa.');
  }
}

/** The unique index a violation came from, as a 409 in pt-PT. */
function uniqueConflict(error: unknown): ConflictError | undefined {
  const pg = error as { code?: string; constraint?: string };
  if (pg.code !== PG_UNIQUE_VIOLATION) return undefined;
  if (pg.constraint === 'systems_name_key') {
    return new ConflictError('Já existe um sistema com este nome.');
  }
  if (pg.constraint === 'systems_wso2_application_id_key') {
    return new ConflictError('Esta aplicação do PDI já está ligada a outro sistema.');
  }
  if (pg.constraint === 'systems_wso2_client_id_key') {
    return new ConflictError('Este client id do PDI já está ligado a outro sistema.');
  }
  return undefined;
}

/**
 * Checks the references a write sets; all problems in one 400. `current` is the system
 * before an update: its institution and the institutions it was already granted.
 */
async function checkReferences(
  db: Queryable,
  systemId: string | null,
  fields: SystemPatch,
  current?: { institutionId: string; groupInstitutionIds: readonly string[] },
): Promise<void> {
  const errors: FieldError[] = [];
  const ownInstitution = fields.institutionId ?? current?.institutionId;
  const granted = fields.groupInstitutionIds ?? current?.groupInstitutionIds ?? [];
  if (fields.groupInstitutionIds !== undefined) {
    const { rows } = await db.query<{ id: string; status: string }>(
      'SELECT id, status FROM institutions WHERE id = ANY ($1::text[])',
      [fields.groupInstitutionIds],
    );
    const status = new Map(rows.map((row) => [row.id, row.status]));
    fields.groupInstitutionIds.forEach((id, index) => {
      const pointer = `/groupInstitutionIds/${String(index)}`;
      if (id === ownInstitution) {
        errors.push(
          field(pointer, 'É a instituição do próprio sistema: não precisa de autorização.'),
        );
      } else if (!status.has(id)) {
        errors.push(field(pointer, `A instituição «${id}» não existe na lista do Avisa.`));
      } else if (status.get(id) === INACTIVE && !current?.groupInstitutionIds.includes(id)) {
        errors.push(field(pointer, `A instituição «${id}» está inativa.`));
      }
    });
  } else if (fields.institutionId !== undefined && granted.includes(fields.institutionId)) {
    errors.push(
      field(
        '/institutionId',
        'O sistema está autorizado a enviar a grupos desta instituição (groupInstitutionIds): ' +
          'retire-a dessa lista na mesma alteração.',
      ),
    );
  }
  if (fields.institutionId !== undefined) {
    const { rows } = await db.query<{ status: string }>(
      'SELECT status FROM institutions WHERE id = $1',
      [fields.institutionId],
    );
    const status = rows[0]?.status;
    if (status === undefined) {
      errors.push(
        field(
          '/institutionId',
          'Esta instituição não existe na lista do Avisa. Atualize a lista de instituições.',
        ),
      );
    } else if (status === INACTIVE) {
      errors.push(field('/institutionId', 'Esta instituição está inativa.'));
    }
  }
  if (fields.emailSenderOverrideId != null) {
    const { rows } = await db.query<{ active: boolean }>(
      'SELECT active FROM email_senders WHERE id = $1',
      [fields.emailSenderOverrideId],
    );
    const sender = rows[0];
    if (sender === undefined) {
      errors.push(field('/emailSenderOverrideId', 'Este remetente de e-mail não existe.'));
    } else if (!sender.active) {
      errors.push(field('/emailSenderOverrideId', 'Este remetente de e-mail está desativado.'));
    }
  }
  if (fields.defaultSmsSenderId != null) {
    const { rows } = await db.query<{ active: boolean }>(
      `SELECT s.active FROM system_sms_senders a JOIN sms_senders s ON s.id = a.sms_sender_id
        WHERE a.system_id = $1 AND a.sms_sender_id = $2`,
      [systemId, fields.defaultSmsSenderId],
    );
    const sender = rows[0];
    if (sender === undefined) {
      errors.push(
        field(
          '/defaultSmsSenderId',
          'Este remetente SMS não está atribuído ao sistema: atribua-o primeiro.',
        ),
      );
    } else if (!sender.active) {
      errors.push(field('/defaultSmsSenderId', 'Este remetente SMS está desativado.'));
    }
  }
  if (errors.length > 0) throw new ValidationError(errors);
}

async function lockOrNotFound(db: Queryable, id: string) {
  const system = await lockSystemFields(db, id);
  if (system === null) throw new NotFoundError('Não existe nenhum sistema com este identificador.');
  return system;
}

async function reload(db: Queryable, id: string): Promise<SystemRecord> {
  const system = await findSystem(db, ALL_INSTITUTIONS, id);
  if (system === null) throw new Error(`system ${id} vanished`);
  return system;
}

export interface SystemServiceDeps {
  pool: pg.Pool;
  /** Needs WEBHOOK_SECRETS_KEY; without it rotation answers 409. */
  webhookSecrets: WebhookSecretService;
}

export function systemService(deps: SystemServiceDeps) {
  const { pool } = deps;

  async function guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw uniqueConflict(error) ?? error;
    }
  }

  return {
    async create(actor: AdminActor, input: NewSystem): Promise<SystemRecord> {
      requireAdmin(actor);
      return guarded(() =>
        auditedWrite(pool, actor, async (client) => {
          await checkReferences(client, null, input);
          const values: Record<string, unknown> = {
            name: input.name,
            displayName: input.displayName,
            institutionId: input.institutionId,
            wso2ApplicationId: input.wso2ApplicationId ?? null,
            wso2ClientId: input.wso2ClientId ?? null,
            webhookUrl: input.webhookUrl ?? null,
            emailSenderOverrideId: input.emailSenderOverrideId ?? null,
            emailReplyTo: input.emailReplyTo ?? null,
            emailLogoUrl: input.emailLogoUrl ?? null,
            smsDailyLimit: input.smsDailyLimit ?? null,
            emailDailyLimit: input.emailDailyLimit ?? null,
            requestsPerMinuteLimit: input.requestsPerMinuteLimit ?? null,
            recipientHourlyLimit: input.recipientHourlyLimit ?? null,
            autenticaClientId: input.autenticaClientId ?? null,
            groupInstitutionIds: input.groupInstitutionIds ?? [],
          };
          const { rows } = await client.query<{ id: string }>(
            `INSERT INTO systems (name, display_name, institution_id, wso2_application_id,
                                  wso2_client_id, webhook_url, email_sender_override_id,
                                  email_reply_to, email_logo_url, sms_daily_limit,
                                  email_daily_limit, requests_per_minute_limit,
                                  recipient_hourly_limit, autentica_client_id,
                                  group_institution_ids)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
             RETURNING id`,
            Object.values(values),
          );
          const id = rows[0]?.id;
          if (id === undefined) throw new Error('INSERT INTO systems returned no row');
          return {
            result: await reload(client, id),
            audit: {
              action: 'system.create',
              targetType: 'system',
              targetId: id,
              institutionId: input.institutionId,
              diff: changes(null, values),
            },
          };
        }),
      );
    },

    /** Changes the given fields; status too (retired is final). */
    async update(actor: AdminActor, id: string, patch: SystemPatch): Promise<SystemRecord> {
      requireAdmin(actor);
      return guarded(() =>
        auditedWrite(pool, actor, async (client) => {
          const before = await lockOrNotFound(client, id);
          if (
            before.status === 'retired' &&
            patch.status !== undefined &&
            patch.status !== 'retired'
          ) {
            throw new ConflictError('Este sistema foi retirado: não pode voltar a ser ativado.');
          }
          const diff = changes(before as unknown as Record<string, unknown>, patch);
          if (Object.keys(diff).length === 0) {
            return { result: await reload(client, id), audit: null };
          }
          const changed = Object.fromEntries(
            Object.entries(patch).filter(([key]) => key in diff),
          ) as SystemPatch;
          await checkReferences(client, id, changed, before);

          const keys = Object.keys(changed) as (keyof SystemFields)[];
          const assignments = keys.map(
            (key, index) =>
              `${SYSTEM_COLUMNS[key]} = $${String(index + 2)}${key === 'status' ? '::system_status' : ''}`,
          );
          await client.query(
            `UPDATE systems SET ${assignments.join(', ')}, updated_at = now() WHERE id = $1`,
            [id, ...keys.map((key) => changed[key])],
          );
          const after = await reload(client, id);
          return {
            result: after,
            audit: {
              action:
                patch.status !== undefined && 'status' in diff ? 'system.status' : 'system.update',
              targetType: 'system',
              targetId: id,
              institutionId: after.institution.id,
              diff,
            },
          };
        }),
      );
    },

    async assignSmsSender(
      actor: AdminActor,
      systemId: string,
      smsSenderId: string,
      makeDefault: boolean,
    ): Promise<SystemRecord> {
      requireAdmin(actor);
      return auditedWrite(pool, actor, async (client) => {
        const system = await lockOrNotFound(client, systemId);
        const { rows } = await client.query<{ name: string; active: boolean }>(
          'SELECT name, active FROM sms_senders WHERE id = $1',
          [smsSenderId],
        );
        const sender = rows[0];
        if (sender === undefined) throw new NotFoundError('Este remetente SMS não existe.');
        if (!sender.active) throw new ConflictError('Este remetente SMS está desativado.');
        const inserted = await client.query(
          `INSERT INTO system_sms_senders (system_id, sms_sender_id) VALUES ($1, $2)
           ON CONFLICT DO NOTHING`,
          [systemId, smsSenderId],
        );
        const becameDefault = makeDefault && system.defaultSmsSenderId !== smsSenderId;
        if (becameDefault) {
          await client.query(
            'UPDATE systems SET default_sms_sender_id = $2, updated_at = now() WHERE id = $1',
            [systemId, smsSenderId],
          );
        }
        const diff: Record<string, unknown> = {};
        if ((inserted.rowCount ?? 0) > 0) diff.smsSenders = { from: null, to: sender.name };
        if (becameDefault) {
          diff.defaultSmsSenderId = { from: system.defaultSmsSenderId, to: smsSenderId };
        }
        return {
          result: await reload(client, systemId),
          audit:
            Object.keys(diff).length === 0
              ? null
              : {
                  action: 'system.assign-sms-sender',
                  targetType: 'system',
                  targetId: systemId,
                  institutionId: system.institutionId,
                  diff,
                },
        };
      });
    },

    async unassignSmsSender(
      actor: AdminActor,
      systemId: string,
      smsSenderId: string,
    ): Promise<SystemRecord> {
      requireAdmin(actor);
      return auditedWrite(pool, actor, async (client) => {
        const system = await lockOrNotFound(client, systemId);
        if (system.defaultSmsSenderId === smsSenderId) {
          throw new ConflictError(
            'Este é o remetente SMS predefinido do sistema: escolha outro predefinido antes de o retirar.',
          );
        }
        const { rows } = await client.query<{ name: string }>(
          `DELETE FROM system_sms_senders a USING sms_senders s
            WHERE a.system_id = $1 AND a.sms_sender_id = $2 AND s.id = a.sms_sender_id
           RETURNING s.name`,
          [systemId, smsSenderId],
        );
        const removed = rows[0];
        if (removed === undefined) {
          throw new NotFoundError('Este remetente SMS não está atribuído ao sistema.');
        }
        return {
          result: await reload(client, systemId),
          audit: {
            action: 'system.unassign-sms-sender',
            targetType: 'system',
            targetId: systemId,
            institutionId: system.institutionId,
            diff: { smsSenders: { from: removed.name, to: null } },
          },
        };
      });
    },

    // --- webhook secrets ------------------------------------------------------------

    async listWebhookSecrets(system: SystemRecord): Promise<WebhookSecretSummary[]> {
      return deps.webhookSecrets.list(system.name);
    },

    /**
     * A new signing secret, shown once. The current one keeps signing for graceHours; the
     * system's first secret is simply issued.
     */
    async rotateWebhookSecret(
      actor: AdminActor,
      system: SystemRecord,
      graceHours: number,
    ): Promise<IssuedWebhookSecret> {
      requireAdmin(actor);
      const audit =
        (action: string) => async (client: pg.PoolClient, issued: IssuedWebhookSecret) => {
          await recordAudit(client, actor, {
            action,
            targetType: 'system',
            targetId: system.id,
            institutionId: system.institution.id,
            // The prefix only: never the secret.
            diff: { webhookSecret: { from: null, to: issued.prefix }, graceHours },
          });
        };
      const current = await deps.webhookSecrets.list(system.name);
      const now = Date.now();
      const active = current.some((s) => s.expiresAt === null || s.expiresAt.getTime() > now);
      return active
        ? deps.webhookSecrets.rotate(system.name, graceHours, audit('system.rotate-webhook-secret'))
        : deps.webhookSecrets.issue(system.name, audit('system.issue-webhook-secret'));
    },

    // --- API keys --------------------------------------------------------------------

    async listApiKeys(system: SystemRecord): Promise<ApiKeySummary[]> {
      return apiKeyService(pgApiKeyRepository(pool)).list(system.name);
    },

    /** A new key for the system, shown once (the same service as the CLI). */
    async issueApiKey(
      actor: AdminActor,
      system: SystemRecord,
      request: { label: string; expiresAt?: Date },
    ): Promise<IssuedApiKey> {
      requireAdmin(actor);
      return auditedWrite(pool, actor, async (client) => {
        const issued = await apiKeyService(pgApiKeyRepository(client)).issue({
          systemName: system.name,
          label: request.label,
          ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
        });
        return {
          result: issued,
          audit: {
            action: 'api-key.issue',
            targetType: 'system',
            targetId: system.id,
            institutionId: system.institution.id,
            diff: changes(null, {
              prefix: issued.prefix,
              label: issued.label,
              expiresAt: issued.expiresAt,
            }),
          },
        };
      });
    },

    /** Refused at once: the next request with the key gets 401. */
    async revokeApiKey(actor: AdminActor, system: SystemRecord, keyId: string): Promise<void> {
      requireAdmin(actor);
      await auditedWrite(pool, actor, async (client) => {
        const { rows } = await client.query<{ prefix: string }>(
          `SELECT prefix FROM system_api_keys
            WHERE id = $1 AND system_id = $2 AND revoked_at IS NULL FOR UPDATE`,
          [keyId, system.id],
        );
        const key = rows[0];
        if (key === undefined) {
          throw new NotFoundError(
            'Este sistema não tem nenhuma chave ativa com este identificador.',
          );
        }
        await apiKeyService(pgApiKeyRepository(client)).revoke(key.prefix);
        return {
          result: undefined,
          audit: {
            action: 'api-key.revoke',
            targetType: 'system',
            targetId: system.id,
            institutionId: system.institution.id,
            diff: { revoked: { from: null, to: key.prefix } },
          },
        };
      });
    },

    /** For the CLI: a system by its slug. */
    async findByName(name: string): Promise<SystemRecord> {
      const { rows } = await pool.query<{ id: string }>('SELECT id FROM systems WHERE name = $1', [
        name,
      ]);
      const id = rows[0]?.id;
      if (id === undefined) throw new NotFoundError(`Não existe nenhum sistema "${name}".`);
      return reload(pool, id);
    },
  };
}

export type SystemService = ReturnType<typeof systemService>;
