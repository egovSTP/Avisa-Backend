/**
 * Templates in the admin API (T4.1). Admins reach every system's templates; a manager
 * only their institution's systems', in SQL (404 for the others). Every write is audited
 * in its transaction.
 *
 * Versions are immutable (avisa_app may update published_at only, once). A new version
 * is published at once or kept as a draft; a draft (a copy of a base template, or one
 * saved with publish: false) is published later, and only while it is the latest
 * version, so publishing never makes an older text current again.
 *
 * Before a version is stored it must pass validateTemplateVersion() (T1.5) and then
 * render, every channel it has, with the sample values its variables declare
 * (declaration.example): a required variable that a text uses needs a sample. Preview
 * and test sends use the same samples.
 *
 * Test sends: one e-mail to the person's own address (their Autentica e-mail, never one
 * from the request), through the normal queue and sender, counted in usage, marked
 * is_test, at most ADMIN_TEST_SEND_DAILY_LIMIT per person per day (UTC). SMS test sends
 * need a phone number from Autentica, which it does not give: they are refused.
 */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { layOutEmail } from '../../channels/email/message.js';
import type { Queryable } from '../../db/transaction.js';
import {
  ConflictError,
  NotFoundError,
  TooManyRequestsError,
  ValidationError,
  type FieldError,
} from '../../http/errors.js';
import { redactString } from '../../logging/redact.js';
import type { AdminActor, Scope } from '../admin/access.js';
import { scopeOf } from '../admin/access.js';
import { auditedWrite, changes } from '../admin/audit.js';
import type { NotificationService } from '../notifications/service.js';
import type { NotificationAccepted } from '../notifications/schemas.js';
import { exampleValues } from './base-templates.js';
import {
  copyBaseTemplateIn,
  listBaseTemplates,
  TEMPLATE_KEY,
  type BaseTemplateSummary,
} from './copy.js';
import type { TemplateVersionRecord } from './repository.js';
import {
  templateChannels,
  templateService,
  validateTemplateVersion,
  type RenderedContent,
  type TemplateChannel,
  type TemplateDefinition,
} from './service.js';

const PG_UNIQUE_VIOLATION = '23505';
/** pg_advisory_xact_lock namespace for the per-person test-send count. */
const TEST_SEND_LOCK = 31_005;

export interface TemplateSummary {
  id: string;
  key: string;
  description: string | null;
  active: boolean;
  system: { id: string; name: string; displayName: string; institutionId: string };
  basedOn: { id: string; key: string } | null;
  /** The latest published version: what notifications use. */
  currentVersion: number | null;
  lastPublishedAt: Date | null;
  /** Channels of the current version (else of the latest draft). */
  channels: TemplateChannel[];
  /** The latest version, when it is a draft. */
  draftVersion: number | null;
}

export interface VersionSummary {
  version: number;
  channels: TemplateChannel[];
  createdAt: Date;
  /** null: a draft. */
  publishedAt: Date | null;
}

export interface TemplateDetail extends TemplateSummary {
  versions: VersionSummary[];
}

export interface VersionDetail extends VersionSummary {
  id: string;
  definition: TemplateDefinition;
}

export interface Preview {
  channels: TemplateChannel[];
  /** The sample values used. */
  variables: Record<string, unknown>;
  sms?: { text: string; parts: number };
  /** In the common layout, with the system's name and logo: as it would arrive. */
  email?: { subject: string; html: string; text: string };
  inapp?: { title: string | null; body: string; link: string | null };
}

export interface TestSendResult {
  notification: NotificationAccepted;
  /** Masked, e.g. a***@inic.gov.st. */
  sentTo: string;
  /** Test sends left today for this person. */
  remainingToday: number;
}

interface SummaryRow {
  id: string;
  key: string;
  description: string | null;
  active: boolean;
  system_id: string;
  system_name: string;
  system_display_name: string;
  institution_id: string;
  based_on_id: string | null;
  based_on_key: string | null;
  current_version: number | null;
  last_published_at: Date | null;
  draft_version: number | null;
  channel_version: TemplateDefinition | null;
}

interface VersionRow {
  id: string;
  version: number;
  created_at: Date;
  published_at: Date | null;
  variables: unknown;
  sms_text: string | null;
  email_subject: string | null;
  email_text: string | null;
  email_html: string | null;
  inapp_title: string | null;
  inapp_body: string | null;
  inapp_link: string | null;
}

const SUMMARY_SQL = `
  SELECT t.id, t.key, t.description, t.active, t.system_id, y.name AS system_name,
         y.display_name AS system_display_name, y.institution_id,
         b.id AS based_on_id, b.key AS based_on_key,
         cur.version AS current_version, cur.published_at AS last_published_at,
         CASE WHEN lat.published_at IS NULL THEN lat.version END AS draft_version,
         json_build_object('smsText', coalesce(cur.sms_text, lat.sms_text),
                           'emailSubject', coalesce(cur.email_subject, lat.email_subject),
                           'inappBody', coalesce(cur.inapp_body, lat.inapp_body))
           AS channel_version
    FROM templates t
    JOIN systems y ON y.id = t.system_id
    LEFT JOIN templates b ON b.id = t.based_on_template_id
    LEFT JOIN LATERAL (SELECT v.version, v.published_at, v.sms_text, v.email_subject, v.inapp_body
                         FROM template_versions v
                        WHERE v.template_id = t.id AND v.published_at IS NOT NULL
                        ORDER BY v.version DESC LIMIT 1) cur ON true
    LEFT JOIN LATERAL (SELECT v.version, v.published_at, v.sms_text, v.email_subject, v.inapp_body
                         FROM template_versions v
                        WHERE v.template_id = t.id
                        ORDER BY v.version DESC LIMIT 1) lat ON true`;

function channelsOf(
  definition: Pick<TemplateDefinition, 'smsText' | 'emailSubject' | 'inappBody'>,
) {
  return [...templateChannels(definition as TemplateVersionRecord)];
}

function toSummary(row: SummaryRow): TemplateSummary {
  return {
    id: row.id,
    key: row.key,
    description: row.description,
    active: row.active,
    system: {
      id: row.system_id,
      name: row.system_name,
      displayName: row.system_display_name,
      institutionId: row.institution_id,
    },
    basedOn:
      row.based_on_id === null || row.based_on_key === null
        ? null
        : { id: row.based_on_id, key: row.based_on_key },
    currentVersion: row.current_version,
    lastPublishedAt: row.last_published_at,
    channels: row.channel_version === null ? [] : channelsOf(row.channel_version),
    draftVersion: row.draft_version,
  };
}

function toDefinition(row: VersionRow): TemplateDefinition {
  return {
    variables: row.variables,
    smsText: row.sms_text,
    emailSubject: row.email_subject,
    emailText: row.email_text,
    emailHtml: row.email_html,
    inappTitle: row.inapp_title,
    inappBody: row.inapp_body,
    inappLink: row.inapp_link,
  };
}

const VERSION_COLUMNS = `v.id, v.version, v.created_at, v.published_at, v.variables, v.sms_text,
  v.email_subject, v.email_text, v.email_html, v.inapp_title, v.inapp_body, v.inapp_link`;

async function summaryOf(db: Queryable, scope: Scope, id: string): Promise<TemplateSummary | null> {
  const { rows } = await db.query<SummaryRow>(
    `${SUMMARY_SQL} WHERE t.id = $1 AND ($2::text IS NULL OR y.institution_id = $2)`,
    [id, scope.institutionId],
  );
  return rows[0] === undefined ? null : toSummary(rows[0]);
}

async function requireTemplate(db: Queryable, scope: Scope, id: string): Promise<TemplateSummary> {
  const template = await summaryOf(db, scope, id);
  if (template === null)
    throw new NotFoundError('Não existe nenhum modelo com este identificador.');
  return template;
}

async function versionRow(
  db: Queryable,
  templateId: string,
  version: number | undefined,
): Promise<VersionRow | null> {
  const { rows } = await db.query<VersionRow>(
    `SELECT ${VERSION_COLUMNS} FROM template_versions v
      WHERE v.template_id = $1 AND ($2::int IS NULL OR v.version = $2)
      ORDER BY v.version DESC LIMIT 1`,
    [templateId, version ?? null],
  );
  return rows[0] ?? null;
}

/** Where a definition's problem points, in the request body. */
function definitionErrors(problems: { field: string; detail: string }[]): FieldError[] {
  return problems.map((problem) => ({
    location: 'body',
    pointer: `/definition/${problem.field}`,
    detail: problem.detail,
  }));
}

/** The e-mail layout's name in a base template's preview when no system is chosen. */
const BASE_PREVIEW_SYSTEM_NAME = 'A sua instituição';

export interface TemplateAdminDeps {
  pool: pg.Pool;
  notifications: Pick<NotificationService, 'submitTest'>;
  testSendDailyLimit: number;
}

export function templateAdminService(deps: TemplateAdminDeps) {
  const { pool } = deps;
  // Versions are rendered by a throwaway id: a small cache is enough.
  const renderer = templateService({ cacheSize: 50 });

  /** Renders every channel of a definition with these values (default: its samples). */
  async function render(
    definition: TemplateDefinition,
    values?: Record<string, unknown>,
  ): Promise<{
    content: RenderedContent;
    channels: TemplateChannel[];
    variables: Record<string, unknown>;
  }> {
    const record: TemplateVersionRecord = {
      ...definition,
      id: randomUUID(),
      templateId: '',
      key: '',
      active: true,
      // Rendering only: the priority plays no part.
      highPriority: false,
      version: 0,
    };
    const channels = channelsOf(definition);
    const variables = values ?? exampleValues(definition);
    const content = await renderer.render(
      record,
      variables as Parameters<typeof renderer.render>[1],
      channels,
    );
    return { content, channels, variables };
  }

  /** 400 unless the definition is valid and renders with its sample values. */
  async function checkPublishable(definition: TemplateDefinition): Promise<void> {
    const problems = validateTemplateVersion(definition);
    if (problems.length > 0) throw new ValidationError(definitionErrors(problems));
    try {
      await render(definition);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      const missing = error.errors.map((e) => e.pointer.replace(/^\/variables\//, ''));
      throw new ValidationError(
        missing.map((name) => ({
          location: 'body',
          pointer: '/definition/variables',
          detail:
            `Indique um exemplo válido para «${name}»: é com ele que o modelo é validado, ` +
            'pré-visualizado e enviado em teste.',
        })),
      );
    }
  }

  async function insertVersion(
    client: pg.PoolClient,
    template: TemplateSummary,
    version: number,
    definition: TemplateDefinition,
    publish: boolean,
  ): Promise<string> {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO template_versions (template_id, system_id, version, variables, sms_text,
                                      email_subject, email_text, email_html, inapp_title,
                                      inapp_body, inapp_link, published_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11,
               CASE WHEN $12 THEN now() END)
       RETURNING id`,
      [
        template.id,
        template.system.id,
        version,
        JSON.stringify(definition.variables),
        definition.smsText,
        definition.emailSubject,
        definition.emailText,
        definition.emailHtml,
        definition.inappTitle,
        definition.inappBody,
        definition.inappLink,
        publish,
      ],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('INSERT INTO template_versions returned no row');
    return id;
  }

  async function systemInScope(
    db: Queryable,
    scope: Scope,
    systemId: string,
    pointer: string | null,
  ): Promise<{ id: string; institutionId: string; status: string }> {
    const { rows } = await db.query<{ id: string; institution_id: string; status: string }>(
      `SELECT id, institution_id, status FROM systems
        WHERE id = $1 AND ($2::text IS NULL OR institution_id = $2)`,
      [systemId, scope.institutionId],
    );
    const system = rows[0];
    if (system === undefined) {
      if (pointer === null)
        throw new NotFoundError('Não existe nenhum sistema com este identificador.');
      throw new ValidationError([
        { location: 'body', pointer, detail: 'Não existe nenhum sistema com este identificador.' },
      ]);
    }
    if (system.status === 'retired') {
      throw new ConflictError('Este sistema foi retirado: não recebe modelos novos.');
    }
    return { id: system.id, institutionId: system.institution_id, status: system.status };
  }

  /** The definition to preview or test-send: the given one, else a stored version. */
  async function definitionFor(
    template: TemplateSummary,
    source: { version?: number; definition?: TemplateDefinition },
  ): Promise<{ definition: TemplateDefinition; versionId: string | null }> {
    if (source.definition !== undefined) {
      const problems = validateTemplateVersion(source.definition);
      if (problems.length > 0) throw new ValidationError(definitionErrors(problems));
      return { definition: source.definition, versionId: null };
    }
    const row = await versionRow(pool, template.id, source.version);
    if (row === null) {
      throw new NotFoundError(
        source.version === undefined
          ? 'Este modelo ainda não tem nenhuma versão.'
          : `Este modelo não tem a versão ${String(source.version)}.`,
      );
    }
    return { definition: toDefinition(row), versionId: row.id };
  }

  async function systemLayout(systemId: string) {
    const { rows } = await pool.query<{
      display_name: string;
      email_logo_url: string | null;
      email_reply_to: string | null;
    }>('SELECT display_name, email_logo_url, email_reply_to FROM systems WHERE id = $1', [
      systemId,
    ]);
    const row = rows[0];
    if (row === undefined) throw new Error(`system ${systemId} vanished`);
    return row;
  }

  return {
    async list(scope: Scope, filter: { systemId?: string } = {}): Promise<TemplateSummary[]> {
      const { rows } = await pool.query<SummaryRow>(
        `${SUMMARY_SQL}
          WHERE ($1::text IS NULL OR y.institution_id = $1)
            AND ($2::uuid IS NULL OR t.system_id = $2)
          ORDER BY y.display_name, t.key`,
        [scope.institutionId, filter.systemId ?? null],
      );
      return rows.map(toSummary);
    },

    async get(scope: Scope, id: string): Promise<TemplateDetail> {
      const template = await requireTemplate(pool, scope, id);
      const { rows } = await pool.query<VersionRow>(
        `SELECT ${VERSION_COLUMNS} FROM template_versions v WHERE v.template_id = $1
          ORDER BY v.version DESC`,
        [id],
      );
      return {
        ...template,
        versions: rows.map((row) => ({
          version: row.version,
          channels: channelsOf(toDefinition(row)),
          createdAt: row.created_at,
          publishedAt: row.published_at,
        })),
      };
    },

    async getVersion(scope: Scope, id: string, version: number): Promise<VersionDetail> {
      await requireTemplate(pool, scope, id);
      const row = await versionRow(pool, id, version);
      if (row === null) throw new NotFoundError(`Este modelo não tem a versão ${String(version)}.`);
      const definition = toDefinition(row);
      return {
        id: row.id,
        version: row.version,
        channels: channelsOf(definition),
        createdAt: row.created_at,
        publishedAt: row.published_at,
        definition,
      };
    },

    async create(
      actor: AdminActor,
      systemId: string,
      input: {
        key: string;
        description?: string | null;
        definition: TemplateDefinition;
        publish: boolean;
      },
    ): Promise<TemplateDetail> {
      const scope = scopeOf(actor);
      await checkPublishable(input.definition);
      let id: string;
      try {
        id = await auditedWrite(pool, actor, async (client) => {
          const system = await systemInScope(client, scope, systemId, null);
          const { rows } = await client.query<{ id: string }>(
            'INSERT INTO templates (system_id, key, description) VALUES ($1, $2, $3) RETURNING id',
            [system.id, input.key, input.description ?? null],
          );
          const templateId = rows[0]?.id;
          if (templateId === undefined) throw new Error('INSERT INTO templates returned no row');
          const template = await requireTemplate(client, scope, templateId);
          await insertVersion(client, template, 1, input.definition, input.publish);
          return {
            result: templateId,
            audit: {
              action: 'template.create',
              targetType: 'template',
              targetId: templateId,
              institutionId: system.institutionId,
              diff: changes(null, {
                systemId: system.id,
                key: input.key,
                description: input.description ?? null,
                version: 1,
                published: input.publish,
              }),
            },
          };
        });
      } catch (error) {
        if ((error as { code?: string }).code === PG_UNIQUE_VIOLATION) {
          throw new ConflictError(`Este sistema já tem um modelo «${input.key}».`);
        }
        throw error;
      }
      return this.get(scope, id);
    },

    /** A new version (the next number), published or kept as a draft. */
    async addVersion(
      actor: AdminActor,
      id: string,
      input: { definition: TemplateDefinition; publish: boolean },
    ): Promise<VersionDetail> {
      const scope = scopeOf(actor);
      await checkPublishable(input.definition);
      const version = await auditedWrite(pool, actor, async (client) => {
        const template = await requireTemplate(client, scope, id);
        // One writer per template at a time: the version numbers stay consecutive.
        await client.query('SELECT 1 FROM templates WHERE id = $1 FOR UPDATE', [id]);
        const latest = await versionRow(client, id, undefined);
        const next = (latest?.version ?? 0) + 1;
        await insertVersion(client, template, next, input.definition, input.publish);
        return {
          result: next,
          audit: {
            action: input.publish ? 'template.publish' : 'template.draft',
            targetType: 'template',
            targetId: id,
            institutionId: template.system.institutionId,
            diff: {
              version: { from: latest?.version ?? null, to: next },
              published: input.publish,
            },
          },
        };
      });
      return this.getVersion(scope, id, version);
    },

    /** Publishes a draft; only the latest version, which is then current. */
    async publish(actor: AdminActor, id: string, version: number): Promise<VersionDetail> {
      const scope = scopeOf(actor);
      const template = await requireTemplate(pool, scope, id);
      const row = await versionRow(pool, id, version);
      if (row === null) throw new NotFoundError(`Este modelo não tem a versão ${String(version)}.`);
      if (row.published_at !== null) {
        throw new ConflictError(`A versão ${String(version)} já foi publicada.`);
      }
      await checkPublishable(toDefinition(row));
      await auditedWrite(pool, actor, async (client) => {
        await client.query('SELECT 1 FROM templates WHERE id = $1 FOR UPDATE', [id]);
        const latest = await versionRow(client, id, undefined);
        if (latest?.version !== version) {
          throw new ConflictError(
            `Há uma versão mais recente (${String(latest?.version)}): só a última pode ser publicada.`,
          );
        }
        const { rowCount } = await client.query(
          `UPDATE template_versions SET published_at = now()
            WHERE template_id = $1 AND version = $2 AND published_at IS NULL`,
          [id, version],
        );
        if (rowCount !== 1)
          throw new ConflictError(`A versão ${String(version)} já foi publicada.`);
        return {
          result: undefined,
          audit: {
            action: 'template.publish',
            targetType: 'template',
            targetId: id,
            institutionId: template.system.institutionId,
            diff: { publishedVersion: { from: template.currentVersion, to: version } },
          },
        };
      });
      return this.getVersion(scope, id, version);
    },

    /** Renders a stored version or an unsaved definition, with sample (or given) values. */
    async preview(
      scope: Scope,
      id: string,
      source: {
        version?: number;
        definition?: TemplateDefinition;
        variables?: Record<string, unknown>;
      },
    ): Promise<Preview> {
      const template = await requireTemplate(pool, scope, id);
      const { definition } = await definitionFor(template, source);
      const { content, channels, variables } = await render(definition, source.variables);
      const preview: Preview = { channels, variables };
      if (content.sms !== undefined) preview.sms = content.sms;
      if (content.inapp !== undefined) preview.inapp = content.inapp;
      if (content.email !== undefined) {
        const system = await systemLayout(template.system.id);
        preview.email = layOutEmail({
          systemName: system.display_name,
          logoUrl: system.email_logo_url,
          hasReplyTo: system.email_reply_to !== null,
          ...content.email,
        });
      }
      return preview;
    },

    /** An e-mail with the sample values to the caller's own address. */
    async testSend(
      actor: AdminActor,
      id: string,
      source: { channel: 'sms' | 'email'; version?: number; definition?: TemplateDefinition },
    ): Promise<TestSendResult> {
      const scope = scopeOf(actor);
      const template = await requireTemplate(pool, scope, id);
      if (source.channel === 'sms') {
        throw new ConflictError(
          'O seu perfil no Autentica não tem número de telemóvel: o envio de teste por SMS não ' +
            'está disponível.',
        );
      }
      const email = actor.email;
      if (email === null) {
        throw new ConflictError(
          'O seu perfil no Autentica não tem endereço de e-mail: não há para onde enviar o teste.',
        );
      }
      const limit = deps.testSendDailyLimit;
      if (limit === 0) throw new ConflictError('Os envios de teste estão desativados.');
      const system = await systemInScope(pool, scope, template.system.id, null);
      if (system.status !== 'active') {
        throw new ConflictError('Este sistema está suspenso: não pode enviar, nem em teste.');
      }
      const { definition, versionId } = await definitionFor(template, source);
      if (!channelsOf(definition).includes('email')) {
        throw new ValidationError([
          {
            location: 'body',
            pointer: '/channel',
            detail: 'Este modelo não tem conteúdo de e-mail.',
          },
        ]);
      }
      let rendered;
      try {
        rendered = await render(definition);
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        throw new ValidationError(
          error.errors.map((e) => ({
            location: 'body',
            pointer: '/definition/variables',
            detail: `Indique um exemplo válido para «${e.pointer.replace(/^\/variables\//, '')}».`,
          })),
        );
      }
      const emailContent = rendered.content.email;
      if (emailContent === undefined) throw new Error('rendered without the e-mail channel');

      let usedToday = 0;
      const notification = await deps.notifications.submitTest({
        system: { id: template.system.id, name: template.system.name },
        requestedBy: actor.sub,
        email,
        templateVersionId: versionId,
        variables: rendered.variables,
        content: emailContent,
        beforeInsert: async (client) => {
          await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [
            TEST_SEND_LOCK,
            actor.sub,
          ]);
          const { rows } = await client.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM notifications
              WHERE is_test AND test_requested_by = $1
                AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
            [actor.sub],
          );
          usedToday = rows[0]?.count ?? 0;
          if (usedToday >= limit) {
            throw new TooManyRequestsError(
              `Já fez os ${String(limit)} envios de teste de hoje. Amanhã pode voltar a enviar.`,
            );
          }
        },
      });
      return {
        notification,
        sentTo: redactString(email),
        remainingToday: Math.max(limit - usedToday - 1, 0),
      };
    },

    async listBase(): Promise<BaseTemplateSummary[]> {
      return listBaseTemplates(pool);
    },

    /**
     * A base template rendered with its examples, as it would reach the device: the
     * gallery's preview (T5.3). The e-mail is laid out with the given system's name and
     * logo (one the caller may see), else with a neutral name.
     */
    async previewBase(scope: Scope, key: string, systemId?: string): Promise<Preview> {
      const { rows } = await pool.query<VersionRow>(
        `SELECT ${VERSION_COLUMNS}
           FROM templates t JOIN template_versions v ON v.template_id = t.id
          WHERE t.system_id IS NULL AND t.key = $1 AND t.active AND v.published_at IS NOT NULL
          ORDER BY v.version DESC LIMIT 1`,
        [key],
      );
      const row = rows[0];
      if (row === undefined) {
        throw new NotFoundError(`Não existe nenhum modelo pronto a usar «${key}».`);
      }
      const { content, channels, variables } = await render(toDefinition(row), undefined);
      const preview: Preview = { channels, variables };
      if (content.sms !== undefined) preview.sms = content.sms;
      if (content.inapp !== undefined) preview.inapp = content.inapp;
      if (content.email !== undefined) {
        const system =
          systemId === undefined
            ? null
            : await systemLayout((await systemInScope(pool, scope, systemId, null)).id);
        preview.email = layOutEmail({
          systemName: system?.display_name ?? BASE_PREVIEW_SYSTEM_NAME,
          logoUrl: system?.email_logo_url ?? null,
          hasReplyTo: system !== null && system.email_reply_to !== null,
          ...content.email,
        });
      }
      return preview;
    },

    /** Copies a base template into a system the caller may write to: a draft, version 1. */
    async copyBase(
      actor: AdminActor,
      baseKey: string,
      input: { systemId: string; key?: string; description?: string },
    ): Promise<TemplateDetail> {
      const scope = scopeOf(actor);
      const key = input.key ?? baseKey;
      if (!TEMPLATE_KEY.test(key)) {
        throw new ValidationError([
          {
            location: 'body',
            pointer: '/key',
            detail: 'Use letras minúsculas, algarismos e hífenes (até 100 caracteres).',
          },
        ]);
      }
      const copied = await auditedWrite(pool, actor, async (client) => {
        const system = await systemInScope(client, scope, input.systemId, '/systemId');
        const result = await copyBaseTemplateIn(client, {
          baseKey,
          systemId: system.id,
          key,
          ...(input.description === undefined ? {} : { description: input.description }),
        });
        return {
          result,
          audit: {
            action: 'template.copy-base',
            targetType: 'template',
            targetId: result.templateId,
            institutionId: system.institutionId,
            diff: changes(null, {
              systemId: system.id,
              key: result.key,
              basedOn: `${result.basedOn.key} v${String(result.basedOn.version)}`,
            }),
          },
        };
      });
      return this.get(scope, copied.templateId);
    },
  };
}

export type TemplateAdminService = ReturnType<typeof templateAdminService>;
