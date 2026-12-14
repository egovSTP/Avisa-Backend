/**
 * The template language: text with {{variable}} placeholders, and nothing else.
 *
 * Logic-less on purpose, and smaller than Mustache: no sections, loops, partials,
 * lambdas or unescaped {{{triple}}} output, so a template can never run code or decide
 * what is escaped. A tiny renderer of our own instead of a library: mustache.js and
 * Handlebars both bring the features we refuse, and this needs about sixty lines.
 *
 * Syntax: {{name}} or {{ name }}, where name is a letter or _ followed by letters,
 * digits or _ (at most 64). Anything else between {{ and }}, or a {{ never closed, is an
 * error, found when the template is compiled (T4.1 refuses such a version).
 */

export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export type Segment = { text: string } | { variable: string };

export interface CompiledTemplate {
  readonly segments: readonly Segment[];
  /** The variables it uses, in order of first use. */
  readonly variables: readonly string[];
}

export class TemplateSyntaxError extends Error {
  constructor(
    message: string,
    /** Where the problem starts, as a character offset in the source. */
    readonly offset: number,
  ) {
    super(message);
    this.name = 'TemplateSyntaxError';
  }
}

const OPEN = '{{';
const CLOSE = '}}';

export function compileTemplate(source: string): CompiledTemplate {
  const segments: Segment[] = [];
  const variables: string[] = [];
  let position = 0;
  for (;;) {
    const open = source.indexOf(OPEN, position);
    if (open === -1) break;
    if (open > position) segments.push({ text: source.slice(position, open) });
    const close = source.indexOf(CLOSE, open + OPEN.length);
    if (close === -1) {
      throw new TemplateSyntaxError('«{{» sem o «}}» que o fecha.', open);
    }
    const inner = source.slice(open + OPEN.length, close);
    if (inner.startsWith('{')) {
      throw new TemplateSyntaxError(
        'Os modelos não aceitam {{{ }}}: cada variável é escapada conforme o canal.',
        open,
      );
    }
    const name = inner.trim();
    if (!VARIABLE_NAME.test(name)) {
      throw new TemplateSyntaxError(
        `«{{${inner}}}» não é uma variável: os modelos só aceitam {{nome}}, sem secções, ` +
          'condições nem outras instruções.',
        open,
      );
    }
    segments.push({ variable: name });
    if (!variables.includes(name)) variables.push(name);
    position = close + CLOSE.length;
  }
  if (position < source.length) segments.push({ text: source.slice(position) });
  return { segments, variables };
}

/**
 * The template with each variable replaced by value(name). The caller decides how a
 * value is escaped for its channel; the template's own text is used as it is.
 */
export function renderTemplate(
  template: CompiledTemplate,
  value: (name: string) => string,
): string {
  return template.segments
    .map((segment) => ('text' in segment ? segment.text : value(segment.variable)))
    .join('');
}
