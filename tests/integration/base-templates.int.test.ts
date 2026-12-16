/**
 * The ready-to-use templates (T3.3 e-mail; T5.3 SMS and in-app) in a real PostgreSQL set up as in production:
 *
 * - the migration created them exactly as src/modules/templates/base-templates.ts defines
 *   them (npm run templates:base-sql writes the SQL);
 * - they are read-only for avisa_app, and cannot be sent as they are;
 * - a copy into a system is a draft with based_on set, used only once published, and
 *   later changes to the base do not reach it;
 * - each renders with the base's example values: e-mail in the common layout, SMS in one
 *   part.
 */
import pg from 'pg';
import { buildEmail } from '../../src/channels/email/message.js';
import type { DeliveryToSend } from '../../src/channels/handler.js';
import { createPool } from '../../src/db/pool.js';
import { ConflictError, NotFoundError, ValidationError } from '../../src/http/errors.js';
import { BASE_TEMPLATES, exampleValues } from '../../src/modules/templates/base-templates.js';
import { copyBaseTemplate, listBaseTemplates } from '../../src/modules/templates/copy.js';
import { pgTemplateLookup } from '../../src/modules/templates/repository.js';
import { templateService } from '../../src/modules/templates/service.js';
import type { TemplateVariables } from '../../src/modules/templates/variables.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { runPrisma } from './support/prisma.js';

const { logger } = captureLogs();
const PG_INSUFFICIENT_PRIVILEGE = '42501';
const PG_CHECK_VIOLATION = '23514';
const PG_FOREIGN_KEY_VIOLATION = '23503';

let database: TestDatabase;
let app: pg.Pool;
let migrator: pg.Client;
let systemId: string;
let otherSystemId: string;

async function one<T extends pg.QueryResultRow>(
  db: Pick<pg.Pool, 'query'>,
  sql: string,
  values: unknown[] = [],
): Promise<T> {
  const row = (await db.query<T>(sql, values)).rows[0];
  if (row === undefined) throw new Error(`no row from: ${sql}`);
  return row;
}

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);

  app = createPool({ databaseUrl: database.roles.appUrl, applicationName: 'base-tpl', logger });
  migrator = new pg.Client({ connectionString: database.roles.migratorUrl });
  await migrator.connect();

  await app.query(
    `INSERT INTO institutions (id, name, status, synced_at) VALUES ('inst-1', 'Finanças', 'active', now())`,
  );
  systemId = (
    await one<{ id: string }>(
      app,
      `INSERT INTO systems (name, display_name, institution_id) VALUES ('govpay', 'GovPay', 'inst-1') RETURNING id`,
    )
  ).id;
  otherSystemId = (
    await one<{ id: string }>(
      app,
      `INSERT INTO systems (name, display_name, institution_id) VALUES ('outro', 'Outro', 'inst-1') RETURNING id`,
    )
  ).id;
}, DATABASE_SETUP_TIMEOUT_MS);

afterAll(async () => {
  await app.end();
  await migrator.end();
  await database.stop();
});

describe('the base templates', () => {
  it('are in the database exactly as defined, version 1, published', async () => {
    const { rows } = await app.query<{
      key: string;
      description: string;
      version: number;
      published: boolean;
      variables: unknown;
      sms_text: string | null;
      email_subject: string | null;
      email_text: string | null;
      email_html: string | null;
      inapp_title: string | null;
      inapp_body: string | null;
      inapp_link: string | null;
    }>(
      `SELECT t.key, t.description, v.version, v.published_at IS NOT NULL AS published, v.variables,
              v.sms_text, v.email_subject, v.email_text, v.email_html, v.inapp_title,
              v.inapp_body, v.inapp_link
         FROM templates t JOIN template_versions v ON v.template_id = t.id
        WHERE t.system_id IS NULL AND v.system_id IS NULL ORDER BY t.key`,
    );
    const expected = [...BASE_TEMPLATES]
      .sort((a, b) => (a.key < b.key ? -1 : 1))
      .map(({ key, description, definition: d }) => ({
        key,
        description,
        version: 1,
        published: true,
        variables: d.variables,
        sms_text: d.smsText,
        email_subject: d.emailSubject,
        email_text: d.emailText,
        email_html: d.emailHtml,
        inapp_title: d.inappTitle,
        inapp_body: d.inappBody,
        inapp_link: d.inappLink,
      }));
    expect(rows).toEqual(expected);
  });

  it('are listed for every institution', async () => {
    const listed = await listBaseTemplates(app);
    expect(listed.map((t) => [t.key, t.channel])).toEqual(
      [...BASE_TEMPLATES].sort((a, b) => (a.key < b.key ? -1 : 1)).map((t) => [t.key, t.channel]),
    );
    expect(listed.find((t) => t.key === 'aviso-simples')).toMatchObject({
      version: 1,
      channel: 'email',
      emailSubject: '{{titulo}}',
      smsText: null,
    });
    expect(listed.find((t) => t.key === 'sms-aviso')).toMatchObject({
      channel: 'sms',
      emailSubject: null,
      smsText: '{{instituicao}}: {{mensagem}} Mais info: {{mais_info}}',
    });
    expect(listed.find((t) => t.key === 'app-informacao')).toMatchObject({
      channel: 'inapp',
      inappTitle: '{{titulo}}',
      inappBody: '{{mensagem}}',
    });
  });

  it('are read-only for avisa_app', async () => {
    await expect(
      app.query(`INSERT INTO templates (system_id, key) VALUES (NULL, 'outro-base')`),
    ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });

    const updated = await app.query(
      `UPDATE templates SET description = 'mudado' WHERE system_id IS NULL`,
    );
    expect(updated.rowCount).toBe(0);

    const base = await one<{ id: string }>(
      app,
      `SELECT id FROM templates WHERE system_id IS NULL AND key = 'aviso-simples'`,
    );
    await expect(
      app.query(
        `INSERT INTO template_versions (template_id, system_id, version, email_subject, email_text)
         VALUES ($1, NULL, 2, 'x', 'y')`,
        [base.id],
      ),
    ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
    // Nor can a system slip a version of its own under a base template (the trigger
    // refuses it before the composite foreign key would).
    await expect(
      app.query(
        `INSERT INTO template_versions (template_id, system_id, version, email_subject, email_text)
         VALUES ($1, $2, 2, 'x', 'y')`,
        [base.id, systemId],
      ),
    ).rejects.toMatchObject({ code: PG_CHECK_VIOLATION });
  });

  it('are not found when a system sends with one', async () => {
    const lookup = pgTemplateLookup(app);
    await expect(lookup.findVersion(systemId, 'aviso-simples', undefined)).resolves.toBeNull();

    const baseVersion = await one<{ id: string }>(
      app,
      `SELECT v.id FROM template_versions v JOIN templates t ON t.id = v.template_id
        WHERE t.system_id IS NULL AND t.key = 'aviso-simples'`,
    );
    await expect(
      app.query(
        `INSERT INTO notifications (system_id, idempotency_key, request_hash, recipient_email,
                                    template_version_id)
         VALUES ($1, 'k-base-1', $2, 'a@example.org', $3)`,
        [systemId, 'ab'.repeat(32), baseVersion.id],
      ),
    ).rejects.toMatchObject({ code: PG_FOREIGN_KEY_VIOLATION });
  });
});

describe('copying a base template into a system', () => {
  it('creates a draft of the system, based on the base, not used until published', async () => {
    const copy = await copyBaseTemplate(app, { baseKey: 'pedido-de-acao', systemId });

    expect(copy).toMatchObject({
      key: 'pedido-de-acao',
      basedOn: { key: 'pedido-de-acao', version: 1 },
    });
    const row = await one<{
      system_id: string;
      based_on: string;
      version: number;
      published_at: Date | null;
    }>(
      app,
      `SELECT t.system_id, t.based_on_template_id AS based_on, v.version, v.published_at
         FROM templates t JOIN template_versions v ON v.template_id = t.id WHERE t.id = $1`,
      [copy.templateId],
    );
    expect(row).toEqual({
      system_id: systemId,
      based_on: copy.basedOn.id,
      version: 1,
      published_at: null,
    });

    const lookup = pgTemplateLookup(app);
    await expect(lookup.findVersion(systemId, 'pedido-de-acao', undefined)).resolves.toBeNull();
    await expect(lookup.findVersion(systemId, 'pedido-de-acao', 1)).resolves.toBeNull();

    // Publishing (T4.1) is the one change avisa_app may make to a version, and only once.
    await app.query('UPDATE template_versions SET published_at = now() WHERE id = $1', [
      copy.versionId,
    ]);
    await expect(lookup.findVersion(systemId, 'pedido-de-acao', undefined)).resolves.toMatchObject({
      id: copy.versionId,
      version: 1,
    });
    await expect(
      app.query('UPDATE template_versions SET published_at = NULL WHERE id = $1', [copy.versionId]),
    ).rejects.toMatchObject({ code: PG_CHECK_VIOLATION });
    await expect(
      app.query(`UPDATE template_versions SET email_subject = 'x' WHERE id = $1`, [copy.versionId]),
    ).rejects.toMatchObject({ code: PG_INSUFFICIENT_PRIVILEGE });
  });

  it('under another key, and refuses a key the system already has', async () => {
    const copy = await copyBaseTemplate(app, {
      baseKey: 'comprovativo',
      systemId,
      key: 'recibo-govpay',
      description: 'Recibo do GovPay',
    });
    expect(copy.key).toBe('recibo-govpay');

    await expect(
      copyBaseTemplate(app, { baseKey: 'comprovativo', systemId, key: 'recibo-govpay' }),
    ).rejects.toBeInstanceOf(ConflictError);
    await expect(
      copyBaseTemplate(app, { baseKey: 'comprovativo', systemId, key: 'Recibo GovPay' }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(copyBaseTemplate(app, { baseKey: 'nao-existe', systemId })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    // Another system may have its own copy under the same key.
    await expect(
      copyBaseTemplate(app, {
        baseKey: 'comprovativo',
        systemId: otherSystemId,
        key: 'recibo-govpay',
      }),
    ).resolves.toMatchObject({ key: 'recibo-govpay' });
  });

  it('keeps its content when the base template changes later', async () => {
    const copy = await copyBaseTemplate(app, { baseKey: 'aviso-simples', systemId });
    const base = await one<{ id: string }>(
      migrator,
      `SELECT id FROM templates WHERE system_id IS NULL AND key = 'aviso-simples'`,
    );
    // A later migration publishes version 2 of the base.
    await migrator.query(
      `INSERT INTO template_versions (template_id, system_id, version, email_subject, email_text)
       VALUES ($1, NULL, 2, 'Novo {{titulo}}', '{{mensagem}}')`,
      [base.id],
    );

    const copied = await one<{ email_subject: string; n: number }>(
      app,
      `SELECT max(email_subject) AS email_subject, count(*)::int AS n
         FROM template_versions WHERE template_id = $1`,
      [copy.templateId],
    );
    expect(copied).toEqual({ email_subject: '{{titulo}}', n: 1 });
    expect((await listBaseTemplates(app)).find((t) => t.key === 'aviso-simples')?.version).toBe(2);
  });

  it('cannot be pointed at a template that is not a base template, nor change system', async () => {
    const own = await one<{ id: string }>(
      app,
      `SELECT id FROM templates WHERE system_id = $1 AND key = 'recibo-govpay'`,
      [systemId],
    );
    await expect(
      app.query(
        `INSERT INTO templates (system_id, key, based_on_template_id) VALUES ($1, 'copia-de-copia', $2)`,
        [systemId, own.id],
      ),
    ).rejects.toMatchObject({ code: PG_CHECK_VIOLATION });
    await expect(
      app.query('UPDATE templates SET system_id = $1 WHERE id = $2', [otherSystemId, own.id]),
    ).rejects.toMatchObject({ code: PG_CHECK_VIOLATION });
  });
});

const EMAIL_BASES = BASE_TEMPLATES.filter((t) => t.channel === 'email');
const OTHER_BASES = BASE_TEMPLATES.filter((t) => t.channel !== 'email');

function asVersion(base: (typeof BASE_TEMPLATES)[number]) {
  return {
    ...base.definition,
    id: `t-${base.key}`,
    templateId: base.key,
    key: base.key,
    highPriority: false,
    active: true,
    version: 1,
  };
}

describe('rendering an SMS or in-app base template', () => {
  it.each(OTHER_BASES.map((t) => [t.key, t] as const))(
    '%s renders with its examples, only for its channel',
    async (_key, base) => {
      const content = await templateService().render(
        asVersion(base),
        exampleValues(base.definition) as TemplateVariables,
        [base.channel],
      );
      const definition = base.definition;
      const channelsWithContent = [
        definition.smsText !== null && 'sms',
        definition.emailSubject !== null && 'email',
        definition.inappBody !== null && 'inapp',
      ].filter(Boolean);
      expect(channelsWithContent).toEqual([base.channel]);
      if (base.channel === 'sms') {
        expect(content.sms?.parts).toBe(1);
        expect(content.sms?.text).not.toMatch(/\{\{/);
      } else {
        expect(content.inapp?.body).not.toMatch(/\{\{/);
        expect(content.inapp?.title).not.toMatch(/\{\{/);
      }
    },
  );
});

describe('rendering a base template in the layout', () => {
  it.each(EMAIL_BASES.map((t) => [t.key, t] as const))(
    '%s renders with its examples, inside the layout',
    async (_key, base) => {
      const content = await templateService().render(
        asVersion(base),
        exampleValues(base.definition) as TemplateVariables,
        ['email'],
      );
      const delivery: DeliveryToSend = {
        deliveryId: '0193a7c0-0000-7000-8000-000000000001',
        notificationId: '0193a7c0-0000-7000-8000-0000000000aa',
        channel: 'email',
        systemId,
        systemDisplayName: 'GovPay',
        systemEmailReplyTo: null,
        systemEmailLogoUrl: null,
        attempts: 0,
        providerReference: null,
        providerSerial: '1',
        ambiguousAttempts: 0,
        highPriority: false,
        confidential: false,
        recipient: { phone: null, email: 'joana@example.org', userId: null },
        smsSenderId: null,
        smsSenderName: null,
        emailSenderId: null,
        emailSender: null,
        content: {
          smsText: null,
          emailSubject: content.email?.subject ?? null,
          emailText: content.email?.text ?? null,
          emailHtml: content.email?.html ?? null,
          inappTitle: null,
          inappBody: null,
          inappLink: null,
        },
      };
      const email = buildEmail(delivery, {
        defaultFrom: 'noreply@avisa.gov.st',
        messageIdDomain: 'avisa.gov.st',
      });
      expect(email?.html).toContain('<h1 style=');
      expect(email?.html).toContain('Enviado pelo Avisa');
      expect(email?.html).not.toMatch(/\{\{\s*[A-Za-z_]/);
      expect(email?.text).not.toMatch(/\{\{\s*[A-Za-z_]/);
    },
  );
});
