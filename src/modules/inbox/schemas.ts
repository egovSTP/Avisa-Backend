/**
 * The /me API's schemas (T6.3): a person's inbox, from Avisa-Frontend or a State portal.
 */
import { z } from '../../http/zod.js';
import { queryBoolean, uuidParam } from '../admin/schemas.js';

export const ME_TAG = 'me';

export const MAX_PAGE_SIZE = 50;
export const DEFAULT_PAGE_SIZE = 20;

/** A system's key: its slug (systems.name), e.g. govpay. */
const systemKey = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .openapi({ description: 'A chave do sistema (por exemplo govpay).', example: 'govpay' });

export const inboxListQuerySchema = z.strictObject({
  system: systemKey.optional().openapi({ description: 'Só as notificações deste sistema.' }),
  unread: queryBoolean.optional().openapi({
    type: 'string',
    enum: ['true', 'false'],
    description: 'true: só as não lidas.',
  }),
  cursor: z
    .string()
    .max(200)
    .optional()
    .openapi({ description: 'O nextCursor da página anterior.' }),
  limit: z.coerce
    .number()
    .int('Tem de ser um número inteiro.')
    .min(1, 'No mínimo 1.')
    .max(MAX_PAGE_SIZE, `No máximo ${String(MAX_PAGE_SIZE)}.`)
    .default(DEFAULT_PAGE_SIZE)
    .openapi({ type: 'integer', minimum: 1, maximum: MAX_PAGE_SIZE, default: DEFAULT_PAGE_SIZE }),
});

export type InboxListQuery = z.output<typeof inboxListQuerySchema>;

export const inboxItemParamsSchema = z.object({ id: uuidParam });

export const readAllBodySchema = z
  .strictObject({
    system: systemKey.optional().openapi({ description: 'Só as deste sistema.' }),
  })
  .optional()
  .openapi('InboxReadAll');

const inboxSystemSchema = z.object({
  key: z.string().openapi({ example: 'govpay' }),
  displayName: z.string().openapi({ example: 'GovPay' }),
});

export const inboxItemSchema = z
  .object({
    id: z.uuid(),
    system: inboxSystemSchema,
    title: z
      .string()
      .nullable()
      .openapi({
        description:
          'Ausente numa mensagem sem título. Numa mensagem confidencial, na lista, sempre ' +
          '«Mensagem confidencial de <sistema>» (ou «Mensagem expirada»).',
      }),
    body: z
      .string()
      .nullable()
      .openapi({
        description:
          'null depois de expirado o prazo de conservação (o título passa a ' +
          '«Notificação expirada»). Numa mensagem confidencial, null exceto em ' +
          'GET /me/notifications/{id}, para a própria pessoa.',
      }),
    link: z
      .string()
      .nullable()
      .openapi({
        description:
          'Ligação https, quando existe. Numa mensagem confidencial, na lista e pelos portais, ' +
          'a página das mensagens no Avisa, onde a pessoa a lê depois de entrar (null depois ' +
          'de expirada).',
      }),
    priority: z.enum(['normal', 'high']),
    createdAt: z.iso.datetime(),
    readAt: z.iso.datetime().nullable(),
    confidential: z.boolean().openapi({
      description:
        'Mensagem confidencial: o conteúdo só vem em GET /me/notifications/{id}, no Avisa ' +
        '(nunca pelos portais), e é apagado ao fim de 30 dias, lida ou não.',
    }),
    expired: z.boolean().openapi({
      description: 'O conteúdo já foi apagado (prazo de conservação); a notificação fica.',
    }),
    openedAt: z.iso.datetime().nullable().openapi({
      description: 'Só confidenciais: quando a pessoa a abriu pela primeira vez.',
    }),
  })
  .openapi('InboxItem');

export type InboxItemView = z.output<typeof inboxItemSchema>;

export const inboxPageSchema = z
  .object({ items: z.array(inboxItemSchema), nextCursor: z.string().nullable() })
  .openapi('InboxPage');

export const unreadCountSchema = z
  .object({
    count: z.int().min(0),
    bySystem: z.record(z.string(), z.int().min(1)).openapi({
      description: 'Por chave de sistema; só os sistemas com notificações por ler.',
      example: { govpay: 2, 'portal-cidadao': 1 },
    }),
  })
  .openapi('InboxUnreadCount');

export const readAllResultSchema = z
  .object({ updated: z.int().min(0).openapi({ description: 'Quantas passaram a lidas.' }) })
  .openapi('InboxReadAllResult');
