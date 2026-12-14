/**
 * The ready-to-use e-mail templates (T3.3): base templates every institution can copy
 * into one of its systems and adapt (copyBaseTemplate(), copy.ts).
 *
 * Base templates have no system (templates.system_id IS NULL) and are read-only for the
 * API and the workers: the database refuses avisa_app any write to them (row-level
 * security, migration 20261217120000_email_layout_bounces). They are created by that
 * migration, from these definitions (scripts/base-templates-sql.ts writes the SQL);
 * tests/integration/base-templates.int.test.ts checks that both agree. A change to a base
 * template is a new version in a new migration; copies already made do not change.
 *
 * They cannot be sent as they are: notifications only use a system's own templates.
 *
 * Content is the e-mail body only; the common layout (channels/email/layout.ts) adds the
 * system's name, logo and Avisa's footer when the e-mail is sent. Every variable has an
 * example, for previews (scripts/preview-email-templates.ts) and test sends (T4.1).
 */
import { EMAIL_COLOURS } from '../../channels/email/html.js';
import type { TemplateDefinition } from './service.js';

export interface BaseTemplate {
  key: string;
  /** Shown in the gallery (T5.3). */
  description: string;
  definition: TemplateDefinition;
}

const { navy } = EMAIL_COLOURS;
const H1 = `<h1 style="margin:0 0 16px;font-size:22px;line-height:28px;font-weight:bold;color:${navy}">`;
const P = '<p style="margin:0 0 16px">';

const titulo = (example: string) => ({
  name: 'titulo',
  type: 'string',
  description: 'Título: o assunto do email e o cabeçalho da mensagem.',
  example,
});
const mensagem = (example: string) => ({
  name: 'mensagem',
  type: 'string',
  description: 'O texto da mensagem. As quebras de linha mantêm-se.',
  example,
});

const NO_OTHER_CHANNELS = {
  smsText: null,
  inappTitle: null,
  inappBody: null,
  inappLink: null,
} as const;

export const BASE_TEMPLATES: readonly BaseTemplate[] = [
  {
    key: 'aviso-simples',
    description: 'Aviso simples: informa, sem pedir nenhuma ação.',
    definition: {
      variables: [
        titulo('Alteração do horário de atendimento'),
        mensagem(
          'A partir de 5 de janeiro, o balcão de atendimento passa a abrir às 8h00 e a fechar ' +
            'às 15h00, de segunda a sexta-feira.\nOs serviços online continuam disponíveis.',
        ),
      ],
      emailSubject: '{{titulo}}',
      emailHtml: `${H1}{{titulo}}</h1>\n${P}{{mensagem}}</p>`,
      emailText: '{{titulo}}\n\n{{mensagem}}',
      ...NO_OTHER_CHANNELS,
    },
  },
  {
    key: 'pedido-de-acao',
    description:
      'Pedido de ação: pede ao destinatário que faça algo até uma data (pagar, renovar, ' +
      'enviar um documento em falta).',
    definition: {
      variables: [
        titulo('Pagamento do imposto pessoal anual'),
        mensagem(
          'O imposto pessoal anual de 2026, no valor de 1 500,00 STN, ainda não foi pago. ' +
            'Pode pagar no GovPay ou num balcão das Finanças.',
        ),
        {
          name: 'prazo',
          type: 'date',
          description: 'Data limite para a ação.',
          example: '2026-12-31',
        },
        {
          name: 'acao',
          type: 'link',
          description: 'O botão: o texto e o endereço https para onde leva.',
          example: { text: 'Pagar agora', url: 'https://govpay.gov.st/pagar/GP-2026-0042' },
        },
      ],
      emailSubject: '{{titulo}}',
      emailHtml:
        `${H1}{{titulo}}</h1>\n${P}{{mensagem}}</p>\n` +
        `${P}Prazo: <strong>{{prazo}}</strong></p>\n{{acao}}`,
      emailText: '{{titulo}}\n\n{{mensagem}}\n\nPrazo: {{prazo}}\n\n{{acao}}',
      ...NO_OTHER_CHANNELS,
    },
  },
  {
    key: 'comprovativo',
    description:
      'Comprovativo: confirma o que foi feito, com os detalhes (recibos, confirmação de ' +
      'pedidos, marcações).',
    definition: {
      variables: [
        titulo('Recibo de pagamento'),
        mensagem('Confirmamos a receção do seu pagamento. Guarde este email como comprovativo.'),
        {
          name: 'detalhes',
          type: 'list',
          description: 'Os detalhes, em linhas de rótulo e valor.',
          example: [
            { label: 'Referência', value: 'GP-2026-0042' },
            { label: 'Valor', value: '1 500,00 STN' },
            { label: 'Data', value: '14/12/2026' },
          ],
        },
        {
          name: 'ligacao',
          type: 'link',
          required: false,
          description: 'Opcional: um botão para ver o pedido ou descarregar o documento.',
          example: { text: 'Ver recibo', url: 'https://govpay.gov.st/recibos/GP-2026-0042' },
        },
      ],
      emailSubject: '{{titulo}}',
      emailHtml: `${H1}{{titulo}}</h1>\n${P}{{mensagem}}</p>\n{{detalhes}}\n{{ligacao}}`,
      emailText: '{{titulo}}\n\n{{mensagem}}\n\n{{detalhes}}\n\n{{ligacao}}',
      ...NO_OTHER_CHANNELS,
    },
  },
];

/** The example value of every variable that has one: a full set for previews. */
export function exampleValues(definition: TemplateDefinition): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  if (!Array.isArray(definition.variables)) return values;
  for (const declaration of definition.variables as { name?: unknown; example?: unknown }[]) {
    if (typeof declaration.name === 'string' && declaration.example !== undefined) {
      values[declaration.name] = declaration.example;
    }
  }
  return values;
}
