import { compileTemplate, renderTemplate, TemplateSyntaxError } from './language.js';

describe('compileTemplate', () => {
  it('finds the variables, with or without spaces, in order of first use', () => {
    const template = compileTemplate('Olá {{ nome }}, ref {{ref}} ({{nome}})');
    expect(template.variables).toEqual(['nome', 'ref']);
    expect(renderTemplate(template, (name) => `<${name}>`)).toBe('Olá <nome>, ref <ref> (<nome>)');
  });

  it('keeps text without placeholders, and lone braces, as they are', () => {
    const template = compileTemplate('a } b }} c { d');
    expect(template.variables).toEqual([]);
    expect(renderTemplate(template, () => 'x')).toBe('a } b }} c { d');
  });

  it.each([
    ['an unclosed placeholder', 'Olá {{nome'],
    ['a section', '{{#pago}}obrigado{{/pago}}'],
    ['an inverted section', '{{^pago}}x{{/pago}}'],
    ['a partial', '{{> cabecalho}}'],
    ['a comment', '{{! nota }}'],
    ['unescaped output', 'Olá {{{nome}}}'],
    ['unescaped output with &', 'Olá {{& nome}}'],
    ['a dotted name', '{{pessoa.nome}}'],
    ['an expression', '{{ valor * 2 }}'],
    ['a call', '{{ process.exit() }}'],
    ['an empty placeholder', 'Olá {{ }}'],
  ])('refuses %s', (_case, source) => {
    expect(() => compileTemplate(source)).toThrow(TemplateSyntaxError);
  });

  it('says where the problem is', () => {
    try {
      compileTemplate('Olá {{#x}}');
      throw new Error('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(TemplateSyntaxError);
      expect((error as TemplateSyntaxError).offset).toBe(4);
    }
  });
});
