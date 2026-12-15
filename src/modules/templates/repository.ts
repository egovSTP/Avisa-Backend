/**
 * Template versions in PostgreSQL, looked up for one system only: a system never sees
 * or uses another system's templates (CLAUDE.md, rule 5), nor a base template (T3.3,
 * which has no system: it is copied first). Only published versions are used: a draft
 * (published_at IS NULL) is not "the highest version", and asking for it by number
 * finds nothing. Plain SQL on the shared pool until the Prisma client arrives (see
 * modules/api-keys/repository.ts).
 */
import type { Queryable } from '../../db/transaction.js';

export interface TemplateVersionRecord {
  id: string;
  templateId: string;
  key: string;
  /** Inactive templates are refused for new notifications. */
  active: boolean;
  /** The template's e-mail jobs jump the queue (T3.2). */
  highPriority: boolean;
  version: number;
  /** As declared, e.g. [{"name": "valor", "type": "money"}]; see variables.ts. */
  variables: unknown;
  smsText: string | null;
  emailSubject: string | null;
  emailText: string | null;
  emailHtml: string | null;
  inappTitle: string | null;
  inappBody: string | null;
  inappLink: string | null;
}

export interface TemplateLookup {
  /** The given version, or the highest one, published; null if the system has no such template. */
  findVersion(
    systemId: string,
    key: string,
    version: number | undefined,
  ): Promise<TemplateVersionRecord | null>;
}

interface VersionRow {
  id: string;
  template_id: string;
  key: string;
  active: boolean;
  high_priority: boolean;
  version: number;
  variables: unknown;
  sms_text: string | null;
  email_subject: string | null;
  email_text: string | null;
  email_html: string | null;
  inapp_title: string | null;
  inapp_body: string | null;
  inapp_link: string | null;
}

export function pgTemplateLookup(db: Queryable): TemplateLookup {
  return {
    async findVersion(systemId, key, version) {
      const { rows } = await db.query<VersionRow>(
        `SELECT v.id, v.template_id, t.key, t.active, t.high_priority, v.version, v.variables,
                v.sms_text, v.email_subject, v.email_text, v.email_html, v.inapp_title, v.inapp_body,
                v.inapp_link
           FROM templates t
           JOIN template_versions v ON v.template_id = t.id AND v.system_id = t.system_id
          WHERE t.system_id = $1 AND t.key = $2 AND ($3::int IS NULL OR v.version = $3)
            AND v.published_at IS NOT NULL
          ORDER BY v.version DESC
          LIMIT 1`,
        [systemId, key, version ?? null],
      );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        id: row.id,
        templateId: row.template_id,
        key: row.key,
        active: row.active,
        highPriority: row.high_priority,
        version: row.version,
        variables: row.variables,
        smsText: row.sms_text,
        emailSubject: row.email_subject,
        emailText: row.email_text,
        emailHtml: row.email_html,
        inappTitle: row.inapp_title,
        inappBody: row.inapp_body,
        inappLink: row.inapp_link,
      };
    },
  };
}
