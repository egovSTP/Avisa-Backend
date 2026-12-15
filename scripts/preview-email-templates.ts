/**
 * Writes the e-mail of every ready-to-use base template and every example template, with
 * its sample values and in the common layout, to tmp/ for review in a browser or an
 * e-mail client (T3.3):
 *
 *   npm run email:preview -- [--system "GovPay"] [--logo https://.../logo.png] [--reply-to]
 *
 * One <key>.html and <key>.txt per template, and tmp/index.html linking them. The same
 * code builds them as the worker does when it sends (templates/service.ts, then
 * channels/email/layout.ts). No database, no SMTP.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { renderEmailLayout } from '../src/channels/email/layout.js';
import { htmlToText, textToHtml } from '../src/channels/email/message.js';
import { escapeHtml } from '../src/channels/email/html.js';
import { BASE_TEMPLATES, exampleValues } from '../src/modules/templates/base-templates.js';
import { EXAMPLE_TEMPLATES } from '../src/modules/templates/examples.js';
import { templateService, type TemplateDefinition } from '../src/modules/templates/service.js';
import type { TemplateVariables } from '../src/modules/templates/variables.js';

const { values: args } = parseArgs({
  options: {
    system: { type: 'string', default: 'GovPay' },
    logo: { type: 'string' },
    'reply-to': { type: 'boolean', default: false },
  },
});

const OUT = new URL('../tmp/', import.meta.url);
mkdirSync(OUT, { recursive: true });

const service = templateService();
const templates: {
  key: string;
  description: string;
  definition: TemplateDefinition;
  base: boolean;
}[] = [
  ...BASE_TEMPLATES.map((t) => ({ ...t, base: true })),
  ...EXAMPLE_TEMPLATES.map((t) => ({ ...t, base: false })),
];

const links: string[] = [];
for (const { key, description, definition, base } of templates) {
  if (definition.emailSubject === null) continue;
  const content = await service.render(
    {
      ...definition,
      id: `preview-${key}`,
      templateId: key,
      key,
      active: true,
      highPriority: false,
      version: 1,
    },
    exampleValues(definition) as TemplateVariables,
    ['email'],
  );
  const email = content.email;
  if (email === undefined) continue;
  const bodyHtml = email.html ?? textToHtml(email.text ?? '');
  const { html, text } = renderEmailLayout({
    systemName: args.system,
    logoUrl: args.logo ?? null,
    subject: email.subject,
    bodyHtml,
    bodyText: email.text ?? htmlToText(bodyHtml),
    hasReplyTo: args['reply-to'],
  });
  writeFileSync(new URL(`${key}.html`, OUT), html);
  writeFileSync(new URL(`${key}.txt`, OUT), text);
  links.push(
    `<li><a href="${key}.html">${escapeHtml(key)}</a> (<a href="${key}.txt">texto</a>)` +
      `${base ? ' <strong>pronto a usar</strong>' : ''}: ${escapeHtml(description)}</li>`,
  );
  process.stdout.write(`tmp/${key}.html\n`);
}

writeFileSync(
  new URL('index.html', OUT),
  '<!DOCTYPE html><html lang="pt"><head><meta charset="utf-8"><title>Modelos de email</title>' +
    `</head><body><h1>Modelos de email</h1><ul>${links.join('')}</ul></body></html>\n`,
);
process.stdout.write('tmp/index.html\n');
