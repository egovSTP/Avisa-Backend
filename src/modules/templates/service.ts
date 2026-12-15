/**
 * TemplateService: turns a template version and the caller's variables into the content
 * of each channel. POST /notifications (T1.3) calls it once the template has been found
 * among the calling system's own; it never looks templates up itself.
 *
 * - The language is language.ts: {{variable}} only, no logic.
 * - Each version declares its variables with a type (variables.ts); a request with
 *   missing or invalid values gets one 400 listing all of them under /variables.
 * - Values are made safe per channel: HTML-escaped in e-mail HTML (line breaks become
 *   <br>), percent-encoded in the in-app link, stripped of control characters everywhere
 *   (no line breaks where a line break could split a header or a title).
 * - link and list values (variables.ts) are rendered by Avisa: a button and a table in
 *   e-mail HTML (inline CSS, Avisa's colours), "text: url" and "label: value" lines
 *   elsewhere. They may not be used in the subject, the in-app title or the in-app link.
 * - E-mail content is the body only: the common layout (channels/email/layout.ts) wraps
 *   it when the e-mail is sent.
 * - SMS text is transliterated to GSM-7 and its parts counted (channels/sms/gsm7.ts).
 *
 * A version that does not compile is Avisa's fault, not the caller's: render() then
 * throws TemplateDefinitionError (a 500). T4.1 runs validateTemplateVersion() before
 * storing a version, so this only happens to a version written some other way.
 */
import {
  EMAIL_COLOURS,
  EMAIL_FONT,
  emailButtonHtml,
  escapeHtml,
} from '../../channels/email/html.js';
import { smsParts, toGsm7 } from '../../channels/sms/gsm7.js';
import { ValidationError } from '../../http/errors.js';
import {
  compileTemplate,
  renderTemplate,
  TemplateSyntaxError,
  type CompiledTemplate,
} from './language.js';
import type { TemplateVersionRecord } from './repository.js';
import {
  BLOCK_TYPES,
  checkVariables,
  declarationsSchema,
  formatValue,
  type FormattedValue,
  type ListRow,
  type TemplateVariables,
  type VariableDeclaration,
} from './variables.js';

export type { TemplateVariables } from './variables.js';

export type TemplateChannel = 'sms' | 'email' | 'inapp';

/** Content per channel; only the channels asked for are present. */
export interface RenderedContent {
  /** GSM-7 text, without accents, and the parts it takes. */
  sms?: { text: string; parts: number };
  email?: { subject: string; text: string | null; html: string | null };
  inapp?: { title: string | null; body: string; link: string | null };
}

export interface TemplateService {
  /**
   * Renders the requested channels. The template is known to support each of them.
   * Throws ValidationError (400) for missing or invalid variables, with pointers under
   * /variables, and TemplateDefinitionError if the version itself is broken.
   */
  render(
    template: TemplateVersionRecord,
    variables: TemplateVariables,
    channels: readonly TemplateChannel[],
  ): Promise<RenderedContent>;
}

/** The channels a template version has content for. */
export function templateChannels(template: TemplateVersionRecord): Set<TemplateChannel> {
  const channels = new Set<TemplateChannel>();
  if (template.smsText !== null) channels.add('sms');
  if (template.emailSubject !== null) channels.add('email');
  if (template.inappBody !== null) channels.add('inapp');
  return channels;
}

// --- definitions ---------------------------------------------------------------------

/** The parts of a version an author writes (T4.1's request body, the seed script). */
export type TemplateDefinition = Pick<
  TemplateVersionRecord,
  | 'variables'
  | 'smsText'
  | 'emailSubject'
  | 'emailText'
  | 'emailHtml'
  | 'inappTitle'
  | 'inappBody'
  | 'inappLink'
>;

const TEXT_FIELDS = [
  'smsText',
  'emailSubject',
  'emailText',
  'emailHtml',
  'inappTitle',
  'inappBody',
  'inappLink',
] as const;
type TextField = (typeof TEXT_FIELDS)[number];

/** A problem with a definition, in pt-PT for the admin panel (T4.1, T5.3). */
export interface TemplateProblem {
  field: TextField | 'variables';
  detail: string;
}

interface CompiledVersion {
  declarations: readonly VariableDeclaration[];
  fields: Readonly<Record<TextField, CompiledTemplate | null>>;
}

/** Thrown by render() for a stored version that does not compile: a 500, not a 400. */
export class TemplateDefinitionError extends Error {
  constructor(
    readonly templateVersionId: string,
    readonly problems: readonly TemplateProblem[],
  ) {
    super(
      `template version ${templateVersionId} is invalid: ` +
        problems.map((p) => `${p.field}: ${p.detail}`).join('; '),
    );
    this.name = 'TemplateDefinitionError';
  }
}

const HAS_CONTROL = /\p{Cc}/u;

/** Fields of one line (a header, a title, an address): no link or list there. */
const SINGLE_LINE_FIELDS: ReadonlySet<TextField> = new Set([
  'emailSubject',
  'inappTitle',
  'inappLink',
]);

function compileDefinition(
  definition: TemplateDefinition,
): { version: CompiledVersion } | { problems: TemplateProblem[] } {
  const problems: TemplateProblem[] = [];

  const declared = declarationsSchema.safeParse(definition.variables);
  if (!declared.success) {
    for (const issue of declared.error.issues) {
      const where = issue.path.length > 0 ? ` (${issue.path.join('.')})` : '';
      problems.push({ field: 'variables', detail: `${issue.message}${where}` });
    }
  }
  const names = new Set(declared.success ? declared.data.map((d) => d.name) : []);
  const blocks = new Set(
    declared.success ? declared.data.filter((d) => BLOCK_TYPES.has(d.type)).map((d) => d.name) : [],
  );
  if (declared.success) {
    declared.data.forEach((declaration, index) => {
      if (declaration.example === undefined) return;
      const checked = formatValue(declaration.type, declaration.example);
      if (typeof checked === 'object' && 'problem' in checked) {
        problems.push({
          field: 'variables',
          detail: `O exemplo de «${declaration.name}» não serve: ${checked.problem} (${String(index)}.example)`,
        });
      }
    });
  }

  const fields = {} as Record<TextField, CompiledTemplate | null>;
  for (const field of TEXT_FIELDS) {
    const source = definition[field];
    fields[field] = null;
    if (source === null) continue;
    try {
      const compiled = compileTemplate(source);
      fields[field] = compiled;
      if (declared.success) {
        for (const name of compiled.variables) {
          if (!names.has(name)) {
            problems.push({ field, detail: `Usa a variável «${name}», que não está declarada.` });
          } else if (blocks.has(name) && SINGLE_LINE_FIELDS.has(field)) {
            problems.push({
              field,
              detail: `A variável «${name}» é uma ligação ou uma lista e não pode ser usada aqui.`,
            });
          }
        }
      }
    } catch (error) {
      if (!(error instanceof TemplateSyntaxError)) throw error;
      problems.push({ field, detail: error.message });
    }
  }

  const { smsText, emailSubject, emailText, emailHtml, inappTitle, inappBody, inappLink } =
    definition;
  if (smsText === null && emailSubject === null && inappBody === null) {
    problems.push({ field: 'smsText', detail: 'O modelo precisa de conteúdo para um canal.' });
  }
  if ((emailSubject === null) !== (emailText === null && emailHtml === null)) {
    problems.push({
      field: 'emailSubject',
      detail: 'O email precisa de assunto e de texto, HTML ou ambos.',
    });
  }
  for (const field of ['emailSubject', 'inappTitle', 'inappLink'] as const) {
    const value = definition[field];
    if (value !== null && HAS_CONTROL.test(value)) {
      problems.push({ field, detail: 'Não pode ter quebras de linha nem caracteres de controlo.' });
    }
  }
  if (inappTitle !== null && inappBody === null) {
    problems.push({ field: 'inappTitle', detail: 'O título precisa do corpo da mensagem.' });
  }
  if (inappLink !== null) {
    if (inappBody === null) {
      problems.push({ field: 'inappLink', detail: 'A ligação precisa do corpo da mensagem.' });
    }
    // The scheme and host are fixed: a variable cannot send the user to another site.
    const origin = /^https:\/\/([^/?#]+)/.exec(inappLink);
    if (origin === null || (origin[1] ?? '').includes('{{')) {
      problems.push({
        field: 'inappLink',
        detail: 'Tem de começar por https:// e um endereço fixo, sem variáveis no domínio.',
      });
    }
  }

  if (problems.length > 0 || !declared.success) return { problems };
  return { version: { declarations: declared.data, fields } };
}

/** The problems in a definition; empty when it can be stored and rendered. */
export function validateTemplateVersion(definition: TemplateDefinition): TemplateProblem[] {
  const result = compileDefinition(definition);
  return 'problems' in result ? result.problems : [];
}

// --- rendering -----------------------------------------------------------------------

/** Unicode direction overrides and isolates: they can make text read differently. */
const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/gu;

/** One line: line breaks and tabs become spaces, other control characters go. */
function oneLine(value: string): string {
  return value
    .replace(BIDI_CONTROLS, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\p{Cc}/gu, '');
}

/** Several lines: \r\n becomes \n; line breaks and tabs stay, other control characters go. */
function lines(value: string): string {
  return value
    .replace(BIDI_CONTROLS, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\P{Cc}\n\t]/gu, '');
}

export { escapeHtml };

type Escape = (value: string) => string;

/** Text in e-mail HTML: escaped, with its line breaks kept as <br>. */
function htmlText(value: string): string {
  return escapeHtml(lines(value)).replace(/\n/g, '<br>\n');
}

const ESCAPES = {
  smsText: oneLine,
  emailSubject: oneLine,
  emailText: lines,
  emailHtml: htmlText,
  inappTitle: oneLine,
  inappBody: lines,
  inappLink: (value: string) => encodeURIComponent(oneLine(value)),
} satisfies Record<TextField, Escape>;

function emailListHtml(rows: readonly ListRow[]): string {
  const { muted, text, rule } = EMAIL_COLOURS;
  const cell = `padding:8px 0;border-bottom:1px solid ${rule};font-family:${EMAIL_FONT};font-size:14px;line-height:20px;vertical-align:top`;
  const body = rows
    .map(
      (row) =>
        `<tr><td width="40%" style="${cell};padding-right:12px;color:${muted}">${htmlText(oneLine(row.label))}</td>` +
        `<td style="${cell};color:${text};font-weight:bold">${htmlText(row.value)}</td></tr>`,
    )
    .join('');
  return (
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" ' +
    `style="margin:16px 0;border-collapse:collapse;border-top:1px solid ${rule}">${body}</table>`
  );
}

/** A link or list value in a field; escape() makes each piece safe for it. */
function renderBlock(
  field: TextField,
  value: Exclude<FormattedValue, string>,
  escape: Escape,
): string {
  if (field === 'emailHtml') {
    return value.type === 'link'
      ? emailButtonHtml(oneLine(value.text), value.url)
      : emailListHtml(value.rows);
  }
  const separator = field === 'smsText' ? '; ' : '\n';
  if (value.type === 'link') return escape(`${value.text}: ${value.url}`);
  return value.rows.map((row) => escape(`${oneLine(row.label)}: ${row.value}`)).join(separator);
}

const CHANNEL_FIELDS: Record<TemplateChannel, readonly TextField[]> = {
  sms: ['smsText'],
  email: ['emailSubject', 'emailText', 'emailHtml'],
  inapp: ['inappTitle', 'inappBody', 'inappLink'],
};

export interface TemplateServiceOptions {
  /** Compiled versions kept in memory (versions are immutable). Default 500. */
  cacheSize?: number;
}

export function templateService(options: TemplateServiceOptions = {}): TemplateService {
  const cacheSize = options.cacheSize ?? 500;
  const cache = new Map<string, CompiledVersion>();

  function compiled(template: TemplateVersionRecord): CompiledVersion {
    const hit = cache.get(template.id);
    if (hit !== undefined) return hit;
    const result = compileDefinition(template);
    if ('problems' in result) throw new TemplateDefinitionError(template.id, result.problems);
    // Versions never change: the oldest entry goes first when the cache is full.
    if (cache.size >= cacheSize) {
      const oldest = cache.keys().next();
      if (oldest.done !== true) cache.delete(oldest.value);
    }
    cache.set(template.id, result.version);
    return result.version;
  }

  return {
    render(template, variables, channels) {
      let version: CompiledVersion;
      try {
        version = compiled(template);
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }

      // A required variable is required only if a requested channel uses it.
      const used = new Set<string>();
      for (const channel of channels) {
        for (const field of CHANNEL_FIELDS[channel]) {
          for (const name of version.fields[field]?.variables ?? []) used.add(name);
        }
      }
      const { values, errors } = checkVariables(version.declarations, variables, used);
      if (errors.length > 0) return Promise.reject(new ValidationError(errors));

      const fill = (field: TextField): string | null => {
        const source = version.fields[field];
        if (source === null) return null;
        const escape: Escape = ESCAPES[field];
        return renderTemplate(source, (name) => {
          const value = values.get(name) ?? '';
          return typeof value === 'string' ? escape(value) : renderBlock(field, value, escape);
        });
      };
      const required = (field: TextField): string => {
        const text = fill(field);
        if (text === null) throw new Error(`template ${template.id} has no ${field}`);
        return text;
      };

      const content: RenderedContent = {};
      for (const channel of new Set(channels)) {
        if (channel === 'sms') {
          const text = toGsm7(required('smsText'));
          content.sms = { text, parts: smsParts(text) };
        } else if (channel === 'email') {
          content.email = {
            subject: required('emailSubject'),
            text: fill('emailText'),
            html: fill('emailHtml'),
          };
        } else {
          content.inapp = {
            title: fill('inappTitle'),
            body: required('inappBody'),
            link: fill('inappLink'),
          };
        }
      }
      return Promise.resolve(content);
    },
  };
}
