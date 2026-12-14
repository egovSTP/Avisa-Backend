/**
 * Two example templates, for development and staging until the admin API (T4.1) creates
 * templates: a payment order by SMS and a payment receipt by e-mail. Seeded with
 * `npm run templates:seed -- <system>` (src/cli/seed-templates.ts).
 */
import type pg from 'pg';
import { withTransaction } from '../../db/transaction.js';
import { validateTemplateVersion, type TemplateDefinition } from './service.js';

export interface ExampleTemplate {
  key: string;
  description: string;
  definition: TemplateDefinition;
}

export const EXAMPLE_TEMPLATES: readonly ExampleTemplate[] = [
  {
    key: 'ordem-pagamento',
    description: 'Exemplo: ordem de pagamento por SMS.',
    definition: {
      variables: [
        {
          name: 'referencia',
          type: 'string',
          description: 'Referência do pagamento.',
          example: 'GP-2026-0042',
        },
        { name: 'valor', type: 'money', description: 'Valor a pagar, em dobras.', example: 1500 },
        {
          name: 'prazo',
          type: 'date',
          description: 'Data limite de pagamento.',
          example: '2026-12-31',
        },
      ],
      smsText:
        'Ordem de pagamento {{referencia}}: {{valor}} a pagar até {{prazo}}. ' +
        'Pague num balcão das Finanças ou no GovPay.',
      emailSubject: null,
      emailText: null,
      emailHtml: null,
      inappTitle: null,
      inappBody: null,
      inappLink: null,
    },
  },
  {
    key: 'recibo-pagamento',
    description: 'Exemplo: recibo de pagamento por email.',
    definition: {
      variables: [
        {
          name: 'nome',
          type: 'string',
          description: 'Nome de quem pagou.',
          example: 'Joana Silva',
        },
        {
          name: 'referencia',
          type: 'string',
          description: 'Referência do pagamento.',
          example: 'GP-2026-0042',
        },
        { name: 'valor', type: 'money', description: 'Valor pago, em dobras.', example: 1500 },
        {
          name: 'data_pagamento',
          type: 'date',
          description: 'Data do pagamento.',
          example: '2026-12-14',
        },
      ],
      smsText: null,
      emailSubject: 'Recibo de pagamento {{referencia}}',
      emailText:
        'Caro(a) {{nome}},\n\n' +
        'Confirmamos o pagamento de {{valor}} em {{data_pagamento}}, referente a {{referencia}}.\n\n' +
        'Guarde este email como comprovativo.',
      emailHtml:
        '<p>Caro(a) {{nome}},</p>' +
        '<p>Confirmamos o pagamento de <strong>{{valor}}</strong> em {{data_pagamento}}, ' +
        'referente a <strong>{{referencia}}</strong>.</p>' +
        '<p>Guarde este email como comprovativo.</p>',
      inappTitle: null,
      inappBody: null,
      inappLink: null,
    },
  },
];

export type SeedOutcome = 'created' | 'exists';

/**
 * Creates each example template, version 1, for the system. A template the system already
 * has under that key is left alone (versions are immutable). Returns what happened to each.
 */
export async function seedExampleTemplates(
  pool: pg.Pool,
  systemId: string,
  templates: readonly ExampleTemplate[] = EXAMPLE_TEMPLATES,
): Promise<Record<string, SeedOutcome>> {
  for (const { key, definition } of templates) {
    const problems = validateTemplateVersion(definition);
    if (problems.length > 0) {
      throw new Error(
        `example template ${key} is invalid: ${problems.map((p) => `${p.field}: ${p.detail}`).join('; ')}`,
      );
    }
  }

  const outcomes: Record<string, SeedOutcome> = {};
  for (const { key, description, definition } of templates) {
    outcomes[key] = await withTransaction(pool, async (client) => {
      const created = await client.query<{ id: string }>(
        `INSERT INTO templates (system_id, key, description) VALUES ($1, $2, $3)
         ON CONFLICT (system_id, key) DO NOTHING RETURNING id`,
        [systemId, key, description],
      );
      const templateId = created.rows[0]?.id;
      if (templateId === undefined) return 'exists';
      const d = definition;
      await client.query(
        `INSERT INTO template_versions (template_id, system_id, version, variables, sms_text,
                                        email_subject, email_text, email_html, inapp_title,
                                        inapp_body, inapp_link)
         VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          templateId,
          systemId,
          JSON.stringify(d.variables),
          d.smsText,
          d.emailSubject,
          d.emailText,
          d.emailHtml,
          d.inappTitle,
          d.inappBody,
          d.inappLink,
        ],
      );
      return 'created';
    });
  }
  return outcomes;
}
