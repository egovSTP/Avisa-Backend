/**
 * A template version's declared variables, and the values a request gives for them.
 *
 * template_versions.variables holds the declarations, e.g.
 *   [{"name": "valor", "type": "money"}, {"name": "prazo", "type": "date", "required": false}]
 * type: string (default), number, date, money, link or list; required: true by default.
 * example: an optional sample value of that type, for previews and test sends (T3.3,
 * T4.1, T5.3).
 *
 * Values arrive as JSON and leave formatted for São Tomé and Príncipe (format.ts):
 * scalars (string, number, date, money) as the text shown to the recipient. Two types are
 * structured, so that a template stays free of logic (language.ts) while still showing a
 * button or a table:
 *   link  {"text": "Pagar agora", "url": "https://..."}: an https address and its label.
 *   list  [{"label": "Referência", "value": "GP-42"}, ...]: label/value rows.
 * Avisa renders them per channel (a button or a table in e-mail HTML, text lines
 * elsewhere), in service.ts, which also does the escaping.
 */
import { z } from 'zod';
import type { FieldError } from '../../http/errors.js';
import { formatDate, formatMoney, formatNumber } from './format.js';
import { VARIABLE_NAME } from './language.js';

export const VARIABLE_TYPES = ['string', 'number', 'date', 'money', 'link', 'list'] as const;
export type VariableType = (typeof VARIABLE_TYPES)[number];

/** Types whose value is structured and rendered as a block (a button, a table). */
export const BLOCK_TYPES: ReadonlySet<VariableType> = new Set(['link', 'list']);

/** Limits of the structured values; the request schema uses the same. */
export const LINK_TEXT_MAX = 100;
export const URL_MAX = 2_048;
export const LIST_ROWS_MAX = 30;
export const LIST_LABEL_MAX = 100;
export const LIST_VALUE_MAX = 1_000;

export interface LinkValue {
  text: string;
  url: string;
}
export interface ListRow {
  label: string;
  value: string;
}

/** Any value a request may give, before it is checked against its declaration. */
export type VariableValue = string | number | boolean | LinkValue | readonly ListRow[];
export type TemplateVariables = Readonly<Record<string, VariableValue>>;

const declarationSchema = z.strictObject({
  name: z.string().regex(VARIABLE_NAME),
  type: z.enum(VARIABLE_TYPES).default('string'),
  required: z.boolean().default(true),
  description: z.string().max(500).optional(),
  /** A sample value of the declared type: checked by validateTemplateVersion(). */
  example: z.unknown().optional(),
});

export type VariableDeclaration = z.output<typeof declarationSchema>;

export const declarationsSchema = z
  .array(declarationSchema)
  .max(100)
  .superRefine((declarations, ctx) => {
    const seen = new Set<string>();
    declarations.forEach(({ name }, index) => {
      if (seen.has(name)) {
        ctx.addIssue({ code: 'custom', path: [index, 'name'], message: 'Variável repetida.' });
      }
      seen.add(name);
    });
  });

/** A calendar date, or a date-time with its offset: never a local time without one. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

const MESSAGES = {
  missing: 'Variável obrigatória em falta.',
  empty: 'Não pode estar vazia.',
  unknown: 'Este modelo não declara esta variável.',
  string: 'Tem de ser texto.',
  number: 'Tem de ser um número.',
  money:
    'Tem de ser um valor em dobras com até duas casas decimais, como número ou texto ' +
    '(1500, 1500.5 ou "1500.50").',
  date:
    'Tem de ser uma data AAAA-MM-DD (2026-12-14), ou data e hora ISO 8601 com o fuso ' +
    '(2026-12-14T10:30:00Z).',
  link:
    'Tem de ser {"text": "…", "url": "https://…"}: um texto de até 100 caracteres, numa ' +
    'linha, e um endereço https.',
  list:
    'Tem de ser uma lista de 1 a 30 linhas [{"label": "…", "value": "…"}], com rótulo ' +
    '(até 100 caracteres, numa linha) e valor (até 1000 caracteres) em texto.',
} as const;

/** A value as Avisa renders it: text for scalars, structure for link and list. */
export type FormattedValue =
  string | { type: 'link'; text: string; url: string } | { type: 'list'; rows: readonly ListRow[] };

const HAS_CONTROL = /\p{Cc}/u;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A single-line, non-blank string of at most max characters. */
function shortLine(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim() !== '' &&
    value.length <= max &&
    !HAS_CONTROL.test(value)
  );
}

/** An absolute https URL with a host, as the WHATWG parser reads it. */
export function isHttpsUrl(value: string): boolean {
  if (value.length > URL_MAX || /\s/.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' && url.hostname !== '' && url.username === '' && url.password === ''
    );
  } catch {
    return false;
  }
}

function formatLink(value: unknown): FormattedValue | { problem: string } {
  if (!isPlainObject(value)) return { problem: MESSAGES.link };
  const keys = Object.keys(value);
  if (keys.length !== 2 || !('text' in value) || !('url' in value)) {
    return { problem: MESSAGES.link };
  }
  const { text, url } = value;
  if (!shortLine(text, LINK_TEXT_MAX) || typeof url !== 'string' || !isHttpsUrl(url)) {
    return { problem: MESSAGES.link };
  }
  return { type: 'link', text: text.trim(), url };
}

function formatList(value: unknown): FormattedValue | { problem: string } {
  if (!Array.isArray(value) || value.length === 0 || value.length > LIST_ROWS_MAX) {
    return { problem: MESSAGES.list };
  }
  const rows: ListRow[] = [];
  for (const row of value as unknown[]) {
    if (!isPlainObject(row) || Object.keys(row).length !== 2) return { problem: MESSAGES.list };
    const { label, value: text } = row;
    if (
      !shortLine(label, LIST_LABEL_MAX) ||
      typeof text !== 'string' ||
      text.trim() === '' ||
      text.length > LIST_VALUE_MAX
    ) {
      return { problem: MESSAGES.list };
    }
    rows.push({ label: label.trim(), value: text });
  }
  return { type: 'list', rows };
}

/** A real calendar day: 2026-02-30 is refused. */
function isCalendarDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** The value as shown, or the reason it is refused. */
export function formatValue(
  type: VariableType,
  value: unknown,
): FormattedValue | { problem: string } {
  switch (type) {
    case 'link':
      return formatLink(value);
    case 'list':
      return formatList(value);
    case 'string':
      if (typeof value !== 'string') return { problem: MESSAGES.string };
      return value.trim() === '' ? { problem: MESSAGES.empty } : value;
    case 'number':
      if (typeof value !== 'number') return { problem: MESSAGES.number };
      try {
        return formatNumber(value);
      } catch {
        return { problem: MESSAGES.number };
      }
    case 'money':
      if (typeof value !== 'string' && typeof value !== 'number') {
        return { problem: MESSAGES.money };
      }
      try {
        return formatMoney(value);
      } catch {
        return { problem: MESSAGES.money };
      }
    case 'date': {
      if (typeof value !== 'string') return { problem: MESSAGES.date };
      if (ISO_DATE.test(value)) {
        return isCalendarDate(value) ? formatDate(value) : { problem: MESSAGES.date };
      }
      if (!ISO_DATE_TIME.test(value) || !isCalendarDate(value.slice(0, 10))) {
        return { problem: MESSAGES.date };
      }
      const instant = new Date(value);
      return Number.isNaN(instant.getTime()) ? { problem: MESSAGES.date } : formatDate(instant);
    }
  }
}

/** RFC 6901: a variable name the caller chose may hold "/" or "~". */
function pointer(name: string): string {
  return `/variables/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

export interface CheckedVariables {
  /** Each declared variable as formatted; "" for an optional one not given. */
  values: ReadonlyMap<string, FormattedValue>;
  errors: FieldError[];
}

/**
 * Checks the request's values against the declarations: every required variable that
 * `used` names given, every value given of its type, no variable the template does not
 * declare. All problems are returned together, sorted by name.
 */
export function checkVariables(
  declarations: readonly VariableDeclaration[],
  given: TemplateVariables,
  used: ReadonlySet<string> = new Set(declarations.map((d) => d.name)),
): CheckedVariables {
  const values = new Map<string, FormattedValue>();
  const problems: [string, string][] = [];
  const declared = new Set(declarations.map((d) => d.name));

  for (const { name, type, required } of declarations) {
    const value = Object.hasOwn(given, name) ? given[name] : undefined;
    if (value === undefined) {
      if (required && used.has(name)) problems.push([name, MESSAGES.missing]);
      values.set(name, '');
      continue;
    }
    const formatted = formatValue(type, value);
    if (typeof formatted === 'object' && 'problem' in formatted) {
      problems.push([name, formatted.problem]);
    } else {
      values.set(name, formatted);
    }
  }
  for (const name of Object.keys(given)) {
    if (!declared.has(name)) problems.push([name, MESSAGES.unknown]);
  }

  problems.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    values,
    errors: problems.map(([name, detail]) => ({
      location: 'body',
      pointer: pointer(name),
      detail,
    })),
  };
}
