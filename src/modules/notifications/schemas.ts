/**
 * POST /notifications and GET /notifications/{id}: the request and response shapes.
 * They validate requests (validate() middleware) and describe them in the OpenAPI
 * document. Messages are pt-PT; unknown fields are refused, so a misspelt field is an
 * error and not silently ignored.
 *
 * Shape rules live here (one recipient field per requested channel, content per channel
 * for raw text, template or text). Rules that need the database (senders assigned to the
 * system, templates owned by it) live in service.ts.
 */
import type { z as zod } from 'zod';
import { z } from '../../http/zod.js';
import {
  LINK_TEXT_MAX,
  LIST_LABEL_MAX,
  LIST_ROWS_MAX,
  LIST_VALUE_MAX,
  URL_MAX,
} from '../templates/variables.js';
import { normalizeStpPhone, PHONE_PROBLEM_MESSAGES } from './phone.js';

export const CHANNELS = ['sms', 'email', 'inapp'] as const;
export type Channel = (typeof CHANNELS)[number];

export const DELIVERY_STATUSES = ['queued', 'sent', 'delivered', 'failed'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** Visible ASCII only, so the key is safe to store, compare and log. */
export const idempotencyKeySchema = z
  .string({ error: 'Indique o cabeçalho Idempotency-Key.' })
  .regex(
    /^[\x21-\x7E]{8,128}$/,
    'Tem de ter 8 a 128 caracteres visíveis (letras, algarismos e sinais, sem espaços).',
  );

const channelSchema = z.enum(CHANNELS).openapi({
  description: 'sms (Unitel), email, inapp (caixa de entrada do utilizador na aplicação).',
});

/** No line breaks or other control characters: they would end up in an e-mail header. */
const singleLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\p{Cc}]*$/u, 'Não pode ter quebras de linha nem caracteres de controlo.');

const phoneSchema = z
  .string()
  .max(32)
  .transform((value, ctx) => {
    const result = normalizeStpPhone(value);
    if (result.ok) return result.e164;
    ctx.issues.push({
      code: 'custom',
      message: PHONE_PROBLEM_MESSAGES[result.problem],
      input: value,
    });
    return z.NEVER;
  })
  .openapi({
    type: 'string',
    description:
      'Número móvel de São Tomé e Príncipe. Aceita 9912345, +239 991 2345, 00239 9912345; ' +
      'é guardado em E.164 (+2399912345).',
    example: '+2399912345',
  });

const emailSchema = z
  .email()
  .max(254)
  .transform((value) => value.toLowerCase())
  .openapi({ type: 'string', format: 'email', example: 'joana@example.org' });

/** A group of people in Autentica (T6.2): inapp only. */
const groupSchema = z
  .strictObject({
    role: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^\p{Cc}]*$/u, 'Não pode ter quebras de linha nem caracteres de controlo.')
      .openapi({
        description:
          'Um perfil (role de cliente) do cliente do próprio sistema no Autentica, por exemplo ' +
          'gestor. Recebem as pessoas com esse perfil, dado diretamente ou por grupo.',
        example: 'gestor',
      }),
    institutionId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .openapi({
        description:
          'A instituição dessas pessoas; por omissão, a do sistema. Outra instituição só com ' +
          'autorização da administração do Avisa.',
      }),
  })
  .openapi('NotificationGroup', {
    description:
      'As pessoas da instituição com o perfil do sistema no Autentica, no momento do envio. ' +
      'Só para o canal inapp: cada pessoa recebe a notificação na sua caixa.',
  });

const recipientSchema = z
  .strictObject({
    phone: phoneSchema.optional(),
    email: emailSchema.optional(),
    userId: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .openapi({ description: 'Identificador do utilizador no Autentica (canal inapp).' }),
    group: groupSchema.optional(),
  })
  .openapi('NotificationRecipient', {
    description:
      'Cada canal pedido precisa do seu campo: sms → phone, email → email, inapp → userId ' +
      'ou group. Os campos de canais não pedidos não são guardados. Com group, o único ' +
      'canal é inapp e não se indica mais nenhum destinatário.',
  });

const templateRefSchema = z
  .strictObject({
    key: z.string().min(1).max(100).openapi({ example: 'recibo-pagamento' }),
    version: z
      .int()
      .min(1)
      .optional()
      .openapi({ description: 'Por omissão, a versão mais recente.' }),
  })
  .openapi('NotificationTemplateRef');

// Shapes only; the limits and the https rule are checked against the declared type
// (templates/variables.ts), so that every problem comes back with its variable.
const linkValueSchema = z
  .strictObject({ text: z.string().max(LINK_TEXT_MAX), url: z.string().max(URL_MAX) })
  .openapi('TemplateLinkValue', {
    description: 'Variável do tipo link: o texto do botão e um endereço https.',
    example: { text: 'Pagar agora', url: 'https://govpay.gov.st/pagar/GP-2026-0042' },
  });

const listValueSchema = z
  .array(
    z.strictObject({
      label: z.string().max(LIST_LABEL_MAX),
      value: z.string().max(LIST_VALUE_MAX),
    }),
  )
  .max(LIST_ROWS_MAX)
  .openapi('TemplateListValue', {
    description: 'Variável do tipo list: de 1 a 30 linhas, cada uma com rótulo e valor.',
    example: [
      { label: 'Referência', value: 'GP-2026-0042' },
      { label: 'Valor', value: '1 500,00 STN' },
    ],
  });

const variablesSchema = z
  .record(
    z.string().min(1).max(64),
    z.union([z.string().max(10_000), z.number(), z.boolean(), linkValueSchema, listValueSchema]),
  )
  .openapi({
    description:
      'Os valores das variáveis que o modelo declara, cada uma com o seu tipo: string (texto), ' +
      'number (número), date (AAAA-MM-DD, ou data e hora ISO 8601 com fuso), money (valor ' +
      'em dobras com até duas casas decimais, como número ou texto: 1500 ou "1500.50"), ' +
      'link ({"text", "url"}: um botão para um endereço https) ou list ([{"label", ' +
      '"value"}]: uma tabela de detalhes). São mostradas como em São Tomé e Príncipe: ' +
      '14/12/2026, 1 500,00 STN. Uma variável em falta, de tipo errado ou que o modelo não ' +
      'declara dá 400.',
    example: { valor: 1500, referencia: 'GP-2026-0042', prazo: '2026-12-31' },
  });

export const textSchema = z
  .strictObject({
    sms: z
      .string()
      .min(1)
      .max(1_600)
      .optional()
      .openapi({
        description:
          'Enviado no alfabeto GSM-7 sem acentos (ã → a, ç → c, « » → "): 160 caracteres numa ' +
          'SMS, 153 por parte numa SMS longa. Um texto com mais partes do que o máximo ' +
          'configurado (por omissão 3 partes, 459 caracteres) é recusado com 400, nunca cortado. ' +
          'O mesmo limite vale para o texto de um modelo depois de preenchido.',
      }),
    emailSubject: singleLine(255).optional(),
    emailHtml: z.string().min(1).max(200_000).optional(),
    emailText: z.string().min(1).max(200_000).optional(),
    inapp: z.string().min(1).max(4_000).optional(),
    inappTitle: singleLine(200)
      .optional()
      .openapi({ description: 'O título na caixa (opcional); só com inapp.' }),
  })
  .openapi('NotificationText', {
    description:
      'Texto já pronto, em vez de um modelo. sms precisa de sms; email de emailSubject e de ' +
      'emailHtml ou emailText; inapp de inapp (inappTitle é opcional). O texto de canais não pedidos não é guardado.',
  });

const sendersSchema = z
  .strictObject({
    sms: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .openapi({ description: 'Sender ID atribuído ao sistema; por omissão, o do sistema.' }),
    email: emailSchema.optional().openapi({
      description:
        'Endereço de envio do sistema (ou o da sua instituição); por omissão, o configurado.',
    }),
  })
  .openapi('NotificationSenders');

const notificationFields = {
  channels: z.array(channelSchema).min(1).max(CHANNELS.length),
  recipient: recipientSchema,
  template: templateRefSchema.optional(),
  variables: variablesSchema.optional(),
  text: textSchema.optional(),
  senders: sendersSchema.optional(),
  callbackUrl: z
    .url({ protocol: /^https?$/, error: 'Tem de ser um URL http(s) válido.' })
    .max(2_048)
    .optional()
    .openapi({
      description: 'Recebe as mudanças de estado deste pedido; substitui o webhook do sistema.',
    }),
  reference: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .openapi({ description: 'O identificador do próprio sistema; devolvido nas respostas.' }),
};

type NotificationFields = zod.output<zod.ZodObject<typeof notificationFields>>;

/**
 * The rules across fields, for the API's body and the dashboard's (T9.1). A confidential
 * dashboard send (T9.2) has rules of its own: checkConfidential().
 */
function checkNotification(
  body: Omit<NotificationFields, 'callbackUrl'> & { confidential?: boolean | undefined },
  ctx: zod.RefinementCtx,
): void {
  if (body.confidential === true) {
    checkConfidential(body, ctx);
    return;
  }
  const issue = (path: PropertyKey[], message: string): void => {
    ctx.addIssue({ code: 'custom', path, message });
  };

  body.channels.forEach((channel, index) => {
    if (body.channels.indexOf(channel) !== index) issue(['channels', index], 'Canal repetido.');
  });

  const { recipient } = body;
  if (recipient.group !== undefined) {
    // No bulk SMS or e-mail: a group is reached in the inbox only (T6.2).
    body.channels.forEach((channel, index) => {
      if (channel !== 'inapp') {
        issue(
          ['channels', index],
          'Um grupo só recebe notificações na aplicação (canal inapp): o envio de SMS e de ' +
            'e-mail a grupos não está disponível.',
        );
      }
    });
    for (const field of ['userId', 'phone', 'email'] as const) {
      if (recipient[field] !== undefined) {
        issue(['recipient', field], 'Indique um grupo (group) ou outro destinatário, não ambos.');
      }
    }
  }
  const needs: Record<Channel, [keyof typeof recipient, unknown]> = {
    sms: ['phone', recipient.phone],
    email: ['email', recipient.email],
    inapp: ['userId', recipient.userId ?? recipient.group],
  };
  for (const channel of new Set(body.channels)) {
    const [field, value] = needs[channel];
    if (value === undefined) {
      issue(['recipient', field], `Obrigatório para o canal ${channel}.`);
    }
  }

  if ((body.template === undefined) === (body.text === undefined)) {
    issue(['template'], 'Indique um modelo (template) ou o texto (text), mas não ambos.');
    return;
  }
  if (body.text === undefined) return;
  if (body.variables !== undefined) {
    issue(['variables'], 'As variáveis só se usam com um modelo (template).');
  }
  const { text } = body;
  for (const channel of new Set(body.channels)) {
    if (channel === 'sms' && text.sms === undefined) {
      issue(['text', 'sms'], 'Obrigatório para o canal sms.');
    }
    if (channel === 'email') {
      if (text.emailSubject === undefined) {
        issue(['text', 'emailSubject'], 'Obrigatório para o canal email.');
      }
      if (text.emailHtml === undefined && text.emailText === undefined) {
        issue(['text', 'emailText'], 'Indique emailText, emailHtml ou ambos para o canal email.');
      }
    }
    if (channel === 'inapp' && text.inapp === undefined) {
      issue(['text', 'inapp'], 'Obrigatório para o canal inapp.');
    }
  }
}

/**
 * A confidential message (T9.2, ADR 0011): to one Autentica person (recipient.userId, never
 * a group), always in their inbox (inapp), where its content goes and nowhere else. SMS and
 * e-mail, if chosen, carry a fixed notice that Avisa writes: no text for them here. The
 * notice e-mail goes to the address Autentica holds, never to one typed in the dashboard.
 */
function checkConfidential(
  body: Omit<NotificationFields, 'callbackUrl'>,
  ctx: zod.RefinementCtx,
): void {
  const issue = (path: PropertyKey[], message: string): void => {
    ctx.addIssue({ code: 'custom', path, message });
  };
  body.channels.forEach((channel, index) => {
    if (body.channels.indexOf(channel) !== index) issue(['channels', index], 'Canal repetido.');
  });
  const { recipient } = body;
  if (recipient.group !== undefined) {
    issue(
      ['recipient', 'group'],
      'Uma mensagem confidencial vai para uma só pessoa do Autentica (userId), nunca para um ' +
        'grupo.',
    );
  }
  if (recipient.userId === undefined) {
    issue(
      ['recipient', 'userId'],
      'Uma mensagem confidencial precisa de uma pessoa do Autentica (userId): só ela a pode ' +
        'ler, depois de entrar.',
    );
  }
  if (recipient.email !== undefined) {
    issue(
      ['recipient', 'email'],
      'Numa mensagem confidencial o aviso por e-mail vai para o endereço que o Autentica tem ' +
        'da pessoa: não indique um endereço.',
    );
  }
  if (!body.channels.includes('inapp')) {
    issue(
      ['channels'],
      'Uma mensagem confidencial só se lê na caixa da pessoa no Avisa: inclua o canal inapp.',
    );
  }
  if (body.channels.includes('sms') && recipient.phone === undefined) {
    issue(['recipient', 'phone'], 'Obrigatório para o canal sms.');
  }
  if (recipient.phone !== undefined && !body.channels.includes('sms')) {
    issue(['recipient', 'phone'], 'Só se indica com o canal sms.');
  }

  if ((body.template === undefined) === (body.text === undefined)) {
    issue(['template'], 'Indique um modelo (template) ou o texto (text), mas não ambos.');
    return;
  }
  if (body.text === undefined) return;
  if (body.variables !== undefined) {
    issue(['variables'], 'As variáveis só se usam com um modelo (template).');
  }
  const { text } = body;
  if (text.inapp === undefined) issue(['text', 'inapp'], 'Obrigatório para o canal inapp.');
  for (const field of ['sms', 'emailSubject', 'emailHtml', 'emailText'] as const) {
    if (text[field] !== undefined) {
      issue(
        ['text', field],
        'Numa mensagem confidencial a SMS e o e-mail levam um aviso fixo, sem o conteúdo: o ' +
          'texto vai só para a caixa (text.inapp).',
      );
    }
  }
}

export const createNotificationBodySchema = z
  .strictObject(notificationFields)
  .superRefine(checkNotification)
  .openapi('NotificationRequest');

/** The API's fields without callbackUrl. */
const dashboardFields: Omit<typeof notificationFields, 'callbackUrl'> = (() => {
  const fields: Partial<typeof notificationFields> = { ...notificationFields };
  delete fields.callbackUrl;
  return fields as Omit<typeof notificationFields, 'callbackUrl'>;
})();

/**
 * POST /admin/notifications (T9.1, ADR 0011): the API's request, on behalf of systemId,
 * with the idempotency key in the body. No callbackUrl: the system did not ask for it.
 */
export const dashboardSendBodySchema = z
  .strictObject({
    systemId: z.uuid().openapi({
      description: 'O sistema em nome do qual se envia: um que o seu perfil pode gerir.',
    }),
    idempotencyKey: z
      .string()
      .regex(
        /^[\x21-\x7E]{8,128}$/,
        'Tem de ter 8 a 128 caracteres visíveis (letras, algarismos e sinais, sem espaços).',
      )
      .openapi({
        description:
          'Uma por mensagem composta (e.g. um UUID): repetir o pedido com ela devolve a ' +
          'notificação já aceite, sem enviar de novo.',
      }),
    ...dashboardFields,
    confidential: z
      .boolean()
      .optional()
      .openapi({
        description:
          'Mensagem confidencial: para uma pessoa do Autentica (recipient.userId), com o ' +
          'canal inapp. O conteúdo fica cifrado e só a pessoa o lê, na sua caixa, depois de ' +
          'entrar. SMS e e-mail, se escolhidos, levam um aviso fixo com a ligação para a ' +
          'caixa (sem o conteúdo); o e-mail vai para o endereço que o Autentica tem da ' +
          'pessoa. O conteúdo é apagado ao fim de CONFIDENTIAL_RETENTION_DAYS (30 dias por ' +
          'omissão), lido ou não.',
      }),
  })
  .superRefine(checkNotification)
  .openapi('DashboardNotificationRequest');

export type DashboardSendRequest = zod.output<typeof dashboardSendBodySchema>;

export type NotificationRequest = zod.output<typeof createNotificationBodySchema>;

export const notificationParamsSchema = z.object({
  id: z.uuid().openapi({ description: 'O id devolvido por POST /notifications.' }),
});

const deliverySummarySchema = z.object({
  channel: channelSchema,
  status: z.enum(DELIVERY_STATUSES),
});

export const notificationAcceptedSchema = z
  .object({
    id: z.uuid(),
    reference: z.string().nullable(),
    deliveries: z.array(deliverySummarySchema),
  })
  .openapi('NotificationAccepted');

const timestamp = z.iso.datetime().nullable();

export const notificationViewSchema = z
  .object({
    id: z.uuid(),
    reference: z.string().nullable(),
    createdAt: z.iso.datetime(),
    template: z.object({ key: z.string(), version: z.int() }).nullable(),
    deliveries: z.array(
      deliverySummarySchema.extend({
        attempts: z.int().openapi({ description: 'Tentativas de envio ao fornecedor.' }),
        smsParts: z.int().nullable().openapi({ description: 'Partes de SMS (só sms).' }),
        lastError: z.string().nullable().openapi({
          description: 'Código e motivo curto do último erro do fornecedor; nunca o conteúdo.',
        }),
        recipients: z
          .int()
          .nullable()
          .openapi({
            description:
              'Só inapp: quantas pessoas receberam a notificação na caixa (1 para um userId, os ' +
              'membros alcançados para um grupo); null enquanto não for entregue.',
          }),
        createdAt: z.iso.datetime(),
        sentAt: timestamp.openapi({ description: 'Aceite pelo fornecedor.' }),
        deliveredAt: timestamp.openapi({ description: 'Entrega confirmada pelo fornecedor.' }),
        failedAt: timestamp,
        updatedAt: z.iso.datetime(),
      }),
    ),
  })
  .openapi('Notification');

export type NotificationAccepted = zod.infer<typeof notificationAcceptedSchema>;
export type NotificationView = zod.infer<typeof notificationViewSchema>;
