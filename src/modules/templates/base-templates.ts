/**
 * The ready-to-use templates (T3.3): base templates every institution can copy into one
 * of its systems and adapt (copyBaseTemplate(), copy.ts). Each one is for one channel:
 * e-mail (T3.3), SMS and in-app (T5.3, the gallery's three tabs). A copy can add the
 * other channels in the editor.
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
 * E-mail content is the body only; the common layout (channels/email/layout.ts) adds the
 * system's name, logo and Avisa's footer when the e-mail is sent. SMS texts fit one part
 * (160 GSM-7 characters) with the examples. The in-app ones have no link: an in-app link
 * needs the institution's own fixed https address (validateTemplateVersion()), which a
 * base template cannot know; the copy adds it. Every variable has an example, for
 * previews (scripts/preview-email-templates.ts) and test sends (T4.1).
 */
import { EMAIL_COLOURS } from '../../channels/email/html.js';
import type { TemplateDefinition } from './service.js';

export type BaseTemplateChannel = 'email' | 'sms' | 'inapp';

export interface BaseTemplate {
  key: string;
  /** The one channel it has content for: the gallery tab it is shown in. */
  channel: BaseTemplateChannel;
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

const SMS_ONLY = {
  emailSubject: null,
  emailText: null,
  emailHtml: null,
  inappTitle: null,
  inappBody: null,
  inappLink: null,
} as const;

const INAPP_ONLY = {
  smsText: null,
  emailSubject: null,
  emailText: null,
  emailHtml: null,
  inappLink: null,
} as const;

/** The short name that starts an SMS, as the recipient knows the sender. */
const instituicao = {
  name: 'instituicao',
  type: 'string',
  description: 'O nome curto da instituição, no início da mensagem (até 11 letras).',
  example: 'MinFinancas',
};

export const BASE_TEMPLATES: readonly BaseTemplate[] = [
  {
    key: 'aviso-simples',
    channel: 'email',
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
    channel: 'email',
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
    channel: 'email',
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
  // --- SMS -----------------------------------------------------------------------------
  {
    key: 'sms-aviso',
    channel: 'sms',
    description: 'Aviso por SMS: uma informação curta, sem pedir nada ao cidadão.',
    definition: {
      variables: [
        instituicao,
        {
          name: 'mensagem',
          type: 'string',
          description: 'O texto do aviso. Curto: o SMS tem 160 caracteres por parte.',
          example: 'A partir de 04/01/2027 as reparticoes atendem de 2a a 6a, das 7h30 as 15h30.',
        },
        {
          name: 'mais_info',
          type: 'string',
          description: 'Onde saber mais: um endereço curto, sem https://.',
          example: 'financas.gov.st',
        },
      ],
      smsText: '{{instituicao}}: {{mensagem}} Mais info: {{mais_info}}',
      ...SMS_ONLY,
    },
  },
  {
    key: 'sms-pedido-de-pagamento',
    channel: 'sms',
    description:
      'Pedido de pagamento por SMS: o que pagar, quanto, até quando e a referência para pagar.',
    definition: {
      variables: [
        instituicao,
        {
          name: 'codigo',
          type: 'string',
          description: 'O número da ordem ou do documento a pagar.',
          example: 'K7Q2M9',
        },
        { name: 'montante', type: 'money', description: 'O valor a pagar.', example: '1500.00' },
        { name: 'prazo', type: 'date', description: 'A data limite.', example: '2026-12-12' },
        {
          name: 'referencia',
          type: 'string',
          description: 'A referência (e a entidade) para pagar.',
          example: 'Ent. 90001 Ref. 522211236',
        },
      ],
      smsText:
        '{{instituicao}}: Ordem {{codigo}} - {{montante}}. Pagar até {{prazo}}. {{referencia}}',
      ...SMS_ONLY,
    },
  },
  {
    key: 'sms-comprovativo',
    channel: 'sms',
    description: 'Comprovativo por SMS: confirma um pagamento ou pedido, com o endereço do recibo.',
    definition: {
      variables: [
        instituicao,
        {
          name: 'confirmacao',
          type: 'string',
          description: 'O que foi feito, numa frase.',
          example: 'Recebemos o pagamento da ordem K7Q2M9',
        },
        { name: 'montante', type: 'money', description: 'O valor.', example: '1500.00' },
        { name: 'data', type: 'date', description: 'Quando.', example: '2026-12-07' },
        {
          name: 'recibo',
          type: 'string',
          description: 'Onde ver o recibo: um endereço curto, sem https://.',
          example: 'financas.gov.st/r/K7Q2M9',
        },
      ],
      smsText: '{{instituicao}}: {{confirmacao}}, {{montante}}, em {{data}}. Recibo: {{recibo}}',
      ...SMS_ONLY,
    },
  },
  {
    key: 'sms-codigo-verificacao',
    channel: 'sms',
    description:
      'Código de verificação por SMS: um código de uso único, com validade curta, para ' +
      'confirmar a identidade.',
    definition: {
      variables: [
        instituicao,
        {
          name: 'codigo',
          type: 'string',
          description: 'O código de uso único.',
          example: '482913',
        },
        {
          name: 'validade',
          type: 'number',
          description: 'Os minutos em que o código é válido.',
          example: 10,
        },
      ],
      smsText:
        '{{instituicao}}: O seu código de verificação é {{codigo}}. Válido {{validade}} ' +
        'minutos. Nunca partilhe este código, nem com funcionários do Estado.',
      ...SMS_ONLY,
    },
  },
  // --- in-app ----------------------------------------------------------------------------
  {
    key: 'app-informacao',
    channel: 'inapp',
    description: 'Informação na aplicação: título e texto curto, para avisos que não pedem nada.',
    definition: {
      variables: [
        {
          name: 'titulo',
          type: 'string',
          description: 'O título da notificação, no sino.',
          example: 'Relatório mensal disponível',
        },
        mensagem('Os pagamentos recebidos em novembro já podem ser consultados e descarregados.'),
      ],
      inappTitle: '{{titulo}}',
      inappBody: '{{mensagem}}',
      ...INAPP_ONLY,
    },
  },
  {
    key: 'app-acao-necessaria',
    channel: 'inapp',
    description:
      'Ação necessária na aplicação: texto e prazo, para pagamentos, renovações e ' +
      'documentos em falta.',
    definition: {
      variables: [
        {
          name: 'titulo',
          type: 'string',
          description: 'O título da notificação, no sino.',
          example: 'Ordem a expirar',
        },
        mensagem('A ordem K7Q2M9 de 1 500,00 STN ainda não foi paga.'),
        {
          name: 'prazo',
          type: 'date',
          description: 'Data limite para a ação.',
          example: '2026-12-12',
        },
      ],
      inappTitle: '{{titulo}}',
      inappBody: '{{mensagem}}\nPrazo: {{prazo}}',
      ...INAPP_ONLY,
    },
  },
  {
    key: 'app-confirmacao',
    channel: 'inapp',
    description:
      'Confirmação na aplicação: texto e uma lista de dados, para recibos, pedidos aceites e ' +
      'marcações.',
    definition: {
      variables: [
        {
          name: 'titulo',
          type: 'string',
          description: 'O título da notificação, no sino.',
          example: 'Pagamento recebido',
        },
        mensagem('A ordem K7Q2M9 foi paga no banco.'),
        {
          name: 'detalhes',
          type: 'list',
          description: 'Os detalhes, em linhas de rótulo e valor.',
          example: [
            { label: 'Montante', value: '1 500,00 STN' },
            { label: 'Referência', value: '9000 1000 0073 893' },
          ],
        },
      ],
      inappTitle: '{{titulo}}',
      inappBody: '{{mensagem}}\n{{detalhes}}',
      ...INAPP_ONLY,
    },
  },
  {
    key: 'app-alerta',
    channel: 'inapp',
    description:
      'Alerta na aplicação: algo falhou e precisa de atenção, com a causa e o que fazer.',
    definition: {
      variables: [
        {
          name: 'titulo',
          type: 'string',
          description: 'O título da notificação, no sino.',
          example: 'SMS não entregue',
        },
        mensagem('O número 99***45 não recebeu a referência da ordem K7Q2M9.'),
        {
          name: 'causa',
          type: 'string',
          description: 'A causa, se for conhecida.',
          example: 'telemóvel desligado ou sem rede',
        },
        {
          name: 'o_que_fazer',
          type: 'string',
          description: 'O que a pessoa pode fazer para resolver.',
          example: 'Reenvie a referência ou entregue-a impressa.',
        },
      ],
      inappTitle: '{{titulo}}',
      inappBody: '{{mensagem}}\nCausa: {{causa}}\n{{o_que_fazer}}',
      ...INAPP_ONLY,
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
