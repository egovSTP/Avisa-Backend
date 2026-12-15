/**
 * The ready-to-use base templates (T3.3): listing them, and copying one into a system.
 * The admin API (T4.1) exposes both; it checks that the caller may write to the system
 * (an institution manager: only their institution's systems) before calling copy.
 *
 * A copy is the system's own template: a new key (the base key unless another is given),
 * based_on_template_id set, and version 1 as a draft (published_at NULL) with the base's
 * latest content. It is not used for notifications until T4.1 publishes it, and changes
 * to the base template later never reach it.
 */
import type pg from 'pg';
import { withTransaction, type Queryable } from '../../db/transaction.js';
import { ConflictError, NotFoundError, ValidationError } from '../../http/errors.js';

export interface BaseTemplateSummary {
  id: string;
  key: string;
  description: string | null;
  /** The base's latest version. */
  version: number;
  variables: unknown;
  /** The channel it is for (each base template has content for one): its gallery tab. */
  channel: 'email' | 'sms' | 'inapp';
  emailSubject: string | null;
  smsText: string | null;
  inappTitle: string | null;
  inappBody: string | null;
}

export interface CopiedTemplate {
  templateId: string;
  versionId: string;
  key: string;
  basedOn: { id: string; key: string; version: number };
}

/** PostgreSQL unique_violation. */
const PG_UNIQUE_VIOLATION = '23505';

/** Template keys: lower-case letters, digits and hyphens, as the base keys. */
export const TEMPLATE_KEY = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/;

export async function listBaseTemplates(db: Queryable): Promise<BaseTemplateSummary[]> {
  const { rows } = await db.query<{
    id: string;
    key: string;
    description: string | null;
    version: number;
    variables: unknown;
    email_subject: string | null;
    sms_text: string | null;
    inapp_title: string | null;
    inapp_body: string | null;
  }>(
    `SELECT DISTINCT ON (t.key) t.id, t.key, t.description, v.version, v.variables,
            v.email_subject, v.sms_text, v.inapp_title, v.inapp_body
       FROM templates t JOIN template_versions v ON v.template_id = t.id
      WHERE t.system_id IS NULL AND t.active AND v.published_at IS NOT NULL
      ORDER BY t.key, v.version DESC`,
  );
  return rows.map((row) => ({
    id: row.id,
    key: row.key,
    description: row.description,
    version: row.version,
    variables: row.variables,
    channel: row.email_subject !== null ? 'email' : row.sms_text !== null ? 'sms' : 'inapp',
    emailSubject: row.email_subject,
    smsText: row.sms_text,
    inappTitle: row.inapp_title,
    inappBody: row.inapp_body,
  }));
}

export interface CopyRequest {
  /** The base template's key. */
  baseKey: string;
  /** The system that gets the copy (already checked by the caller). */
  systemId: string;
  /** The copy's key; default the base key. */
  key?: string;
  description?: string;
}

export async function copyBaseTemplate(
  pool: pg.Pool,
  request: CopyRequest,
): Promise<CopiedTemplate> {
  checkKey(request.key ?? request.baseKey);
  return withTransaction(pool, (client) => copyBaseTemplateIn(client, request));
}

function checkKey(key: string): void {
  if (!TEMPLATE_KEY.test(key)) {
    throw new ValidationError([
      {
        location: 'body',
        pointer: '/key',
        detail: 'Use letras minúsculas, algarismos e hífenes (até 100 caracteres).',
      },
    ]);
  }
}

/** The copy on a client already in a transaction (the admin API audits in the same one). */
export async function copyBaseTemplateIn(
  client: pg.PoolClient,
  request: CopyRequest,
): Promise<CopiedTemplate> {
  const key = request.key ?? request.baseKey;
  checkKey(key);
  const base = (
    await client.query<{
      template_id: string;
      description: string | null;
      version_id: string;
      version: number;
    }>(
      `SELECT t.id AS template_id, t.description, v.id AS version_id, v.version
         FROM templates t JOIN template_versions v ON v.template_id = t.id
        WHERE t.system_id IS NULL AND t.key = $1 AND t.active AND v.published_at IS NOT NULL
        ORDER BY v.version DESC LIMIT 1`,
      [request.baseKey],
    )
  ).rows[0];
  if (base === undefined) {
    throw new NotFoundError(`Não existe nenhum modelo pronto a usar «${request.baseKey}».`);
  }

  await client.query('SAVEPOINT copy');
  let templateId: string;
  try {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO templates (system_id, key, description, based_on_template_id)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [request.systemId, key, request.description ?? base.description, base.template_id],
    );
    const id = inserted.rows[0]?.id;
    if (id === undefined) throw new Error('INSERT INTO templates returned no row');
    templateId = id;
  } catch (error) {
    if ((error as { code?: string }).code === PG_UNIQUE_VIOLATION) {
      await client.query('ROLLBACK TO SAVEPOINT copy');
      throw new ConflictError(
        `Este sistema já tem um modelo «${key}». Escolha outra chave para a cópia.`,
      );
    }
    throw error;
  }

  const version = await client.query<{ id: string }>(
    `INSERT INTO template_versions (template_id, system_id, version, variables, sms_text,
                                    email_subject, email_text, email_html, inapp_title,
                                    inapp_body, inapp_link, published_at)
     SELECT $1, $2, 1, variables, sms_text, email_subject, email_text, email_html,
            inapp_title, inapp_body, inapp_link, NULL
       FROM template_versions WHERE id = $3
     RETURNING id`,
    [templateId, request.systemId, base.version_id],
  );
  const versionId = version.rows[0]?.id;
  if (versionId === undefined) throw new Error('INSERT INTO template_versions returned no row');
  return {
    templateId,
    versionId,
    key,
    basedOn: { id: base.template_id, key: request.baseKey, version: base.version },
  };
}
