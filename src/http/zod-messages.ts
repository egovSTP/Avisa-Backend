/**
 * Validation messages in Portuguese (pt-PT), for the field errors returned to callers.
 *
 * Passed per parse (schema.safeParse(input, { error: ptPtErrorMap })), not set globally,
 * so a message written on a schema still wins and other zod uses (env.ts) are unaffected.
 */
import type { z } from 'zod';

const TYPE_NAMES: Record<string, string> = {
  string: 'texto',
  number: 'um número',
  int: 'um número inteiro',
  bigint: 'um número inteiro',
  boolean: 'verdadeiro ou falso',
  object: 'um objeto',
  array: 'uma lista',
  date: 'uma data',
  null: 'nulo',
};

const FORMAT_NAMES: Record<string, string> = {
  email: 'um endereço de email válido',
  url: 'um URL válido',
  uuid: 'um UUID válido',
  datetime: 'uma data e hora ISO 8601 (ex.: 2026-12-10T14:30:00Z)',
  date: 'uma data ISO 8601 (ex.: 2026-12-10)',
  e164: 'um número de telefone no formato internacional (ex.: +2399912345)',
};

function typeName(type: string): string {
  return TYPE_NAMES[type] ?? type;
}

function sizeMessage(
  origin: string,
  bound: number | bigint | Date,
  inclusive: boolean | undefined,
  direction: 'min' | 'max',
): string {
  const limit = String(bound);
  const atLeast = direction === 'min';
  switch (origin) {
    case 'string':
      return atLeast
        ? `Tem de ter pelo menos ${limit} caracteres.`
        : `Tem de ter no máximo ${limit} caracteres.`;
    case 'array':
    case 'set':
      return atLeast
        ? `Tem de ter pelo menos ${limit} elementos.`
        : `Tem de ter no máximo ${limit} elementos.`;
    default:
      if (atLeast) {
        return inclusive === false
          ? `Tem de ser maior do que ${limit}.`
          : `Tem de ser ${limit} ou mais.`;
      }
      return inclusive === false
        ? `Tem de ser menor do que ${limit}.`
        : `Tem de ser ${limit} ou menos.`;
  }
}

export const ptPtErrorMap: z.core.$ZodErrorMap = (issue) => {
  switch (issue.code) {
    case 'invalid_type':
      return issue.input === undefined
        ? 'Campo obrigatório.'
        : `Tem de ser ${typeName(issue.expected)}.`;
    case 'too_small':
      return sizeMessage(issue.origin, issue.minimum, issue.inclusive, 'min');
    case 'too_big':
      return sizeMessage(issue.origin, issue.maximum, issue.inclusive, 'max');
    case 'invalid_format':
      return issue.format === 'regex'
        ? 'Formato inválido.'
        : `Tem de ser ${FORMAT_NAMES[issue.format] ?? `no formato ${issue.format}`}.`;
    case 'invalid_value':
      return `Valor não aceite. Valores aceites: ${issue.values.map((v) => String(v)).join(', ')}.`;
    case 'unrecognized_keys':
      return 'Campo não reconhecido.';
    case 'not_multiple_of':
      return `Tem de ser múltiplo de ${String(issue.divisor)}.`;
    default:
      return 'Valor inválido.';
  }
};
