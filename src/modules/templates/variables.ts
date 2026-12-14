/**
 * A template version's declared variables, and the values a request gives for them.
 *
 * template_versions.variables holds the declarations, e.g.
 *   [{"name": "valor", "type": "money"}, {"name": "prazo", "type": "date", "required": false}]
 * type: string (default), number, date or money; required: true by default.
 *
 * Values arrive as JSON (string, number or boolean) and leave as the text shown to the
 * recipient, formatted for São Tomé and Príncipe (format.ts). Escaping for each channel
 * happens later, in service.ts.
 */
import { z } from 'zod';
import type { FieldError } from '../../http/errors.js';
import { formatDate, formatMoney, formatNumber } from './format.js';
import { VARIABLE_NAME } from './language.js';

export const VARIABLE_TYPES = ['string', 'number', 'date', 'money'] as const;
export type VariableType = (typeof VARIABLE_TYPES)[number];

const declarationSchema = z.strictObject({
  name: z.string().regex(VARIABLE_NAME),
  type: z.enum(VARIABLE_TYPES).default('string'),
  required: z.boolean().default(true),
  description: z.string().max(500).optional(),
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

export type VariableValue = string | number | boolean;
export type TemplateVariables = Readonly<Record<string, VariableValue>>;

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
} as const;

/** A real calendar day: 2026-02-30 is refused. */
function isCalendarDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** The text shown for one value, or the reason it is refused. */
function formatValue(type: VariableType, value: VariableValue): string | { problem: string } {
  switch (type) {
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
      if (typeof value === 'boolean') return { problem: MESSAGES.money };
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
  /** The formatted text of each declared variable; "" for an optional one not given. */
  values: ReadonlyMap<string, string>;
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
  const values = new Map<string, string>();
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
    if (typeof formatted === 'string') values.set(name, formatted);
    else problems.push([name, formatted.problem]);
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
