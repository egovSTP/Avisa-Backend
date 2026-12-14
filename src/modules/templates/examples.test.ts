import { EXAMPLE_TEMPLATES } from './examples.js';
import type { TemplateVersionRecord } from './repository.js';
import { templateService, validateTemplateVersion } from './service.js';

function example(key: string): TemplateVersionRecord {
  const found = EXAMPLE_TEMPLATES.find((t) => t.key === key);
  if (found === undefined) throw new Error(`no example ${key}`);
  return {
    id: key,
    templateId: key,
    key,
    active: true,
    highPriority: false,
    version: 1,
    ...found.definition,
  };
}

describe('example templates', () => {
  it.each(EXAMPLE_TEMPLATES.map((t) => [t.key, t.definition] as const))(
    '%s is valid',
    (_key, definition) => {
      expect(validateTemplateVersion(definition)).toEqual([]);
    },
  );

  it('renders the payment order as one GSM-7 SMS', async () => {
    const { sms } = await templateService().render(
      example('ordem-pagamento'),
      { referencia: 'OP-2026-0042', valor: '1500', prazo: '2026-12-31' },
      ['sms'],
    );
    expect(sms).toEqual({
      text:
        'Ordem de pagamento OP-2026-0042: 1 500,00 STN a pagar ate 31/12/2026. ' +
        'Pague num balcao das Financas ou no GovPay.',
      parts: 1,
    });
  });

  it('renders the receipt e-mail', async () => {
    const { email } = await templateService().render(
      example('recibo-pagamento'),
      { nome: 'Joana', referencia: 'GP-7', valor: 250.5, data_pagamento: '2026-12-14' },
      ['email'],
    );
    expect(email?.subject).toBe('Recibo de pagamento GP-7');
    expect(email?.text).toContain('Confirmamos o pagamento de 250,50 STN em 14/12/2026');
    expect(email?.html).toContain('<strong>250,50 STN</strong>');
  });
});
