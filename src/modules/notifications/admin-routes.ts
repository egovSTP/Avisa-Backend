/**
 * /admin/notifications (T4.1): search, and one notification with its delivery events.
 * Scoped: a manager sees their institution's systems' notifications only (404 for the
 * others). Never the content; recipients masked. The search goes in the body, so a
 * recipient searched for never reaches the access log; it is matched as stored and, after
 * the retention purge, by its keyed hash (with RECIPIENT_HASH_KEY).
 */
import type { Router } from 'express';
import type pg from 'pg';
import { problemResponse, type OpenAPIRegistry } from '../../http/openapi.js';
import { z } from '../../http/zod.js';
import { validate } from '../../middleware/validate.js';
import { actorOf, scopeOf } from '../admin/access.js';
import { ADMIN_SECURITY, ADMIN_TAG, adminProblems } from '../admin/openapi.js';
import { idParamsSchema, timestamp, uuidParam } from '../admin/schemas.js';
import type { RecipientHashKey } from '../retention/recipient-hash.js';
import { findNotificationDetail, searchNotifications } from './admin.js';
import { CHANNELS, DELIVERY_STATUSES } from './schemas.js';

const searchBodySchema = z
  .strictObject({
    systemId: uuidParam.optional(),
    institutionId: z.string().min(1).max(200).optional(),
    status: z.enum(DELIVERY_STATUSES).optional().openapi({ description: 'De algum dos canais.' }),
    channel: z.enum(CHANNELS).optional(),
    from: z.iso
      .datetime({ offset: true })
      .optional()
      .transform((v) => (v === undefined ? undefined : new Date(v))),
    to: z.iso
      .datetime({ offset: true })
      .optional()
      .transform((v) => (v === undefined ? undefined : new Date(v))),
    recipient: z
      .string()
      .trim()
      .min(3)
      .max(254)
      .optional()
      .openapi({
        description:
          'Um número de telemóvel ou e-mail completo: só as notificações para ele, também ' +
          'depois de o conteúdo ser purgado (pelo hash do destinatário).',
      }),
    test: z
      .boolean()
      .optional()
      .openapi({ description: 'Só os envios de teste, ou só os outros.' }),
    limit: z.int().min(1).max(200).default(50),
    cursor: z
      .string()
      .max(200)
      .optional()
      .openapi({ description: 'O nextCursor da página anterior.' }),
  })
  .openapi('NotificationSearch');

const deliveryLineSchema = z.object({
  channel: z.enum(CHANNELS),
  status: z.enum(DELIVERY_STATUSES),
  attempts: z.int(),
  lastError: z
    .string()
    .nullable()
    .openapi({ description: 'O código do último erro, e.g. UNITEL_HTTP_503 ou SMTP_550.' }),
  smsParts: z
    .int()
    .nullable()
    .openapi({ description: 'Partes de SMS faturadas; null nos outros canais.' }),
  recipients: z.int().nullable().openapi({
    description: 'Só inapp: as pessoas que receberam a notificação na caixa (T6.2).',
  }),
  sentAt: timestamp.nullable(),
  deliveredAt: timestamp.nullable(),
  failedAt: timestamp.nullable(),
  updatedAt: timestamp,
});

const lineSchema = z
  .object({
    id: z.uuid(),
    system: z.object({
      id: z.uuid(),
      name: z.string(),
      displayName: z.string(),
      institutionId: z.string(),
    }),
    reference: z.string().nullable(),
    createdAt: timestamp,
    template: z.object({ key: z.string(), version: z.int() }).nullable(),
    recipient: z.object({
      phone: z.string().nullable().openapi({ description: 'Mascarado: 99***45.' }),
      email: z.string().nullable().openapi({ description: 'Mascarado: j***@example.org.' }),
      userId: z.boolean().openapi({ description: 'Tem destinatário na aplicação.' }),
      group: z.object({ role: z.string(), institutionId: z.string() }).nullable().openapi({
        description: 'Um grupo do Autentica (perfil e instituição); nunca os membros.',
      }),
    }),
    test: z.boolean(),
    origin: z.enum(['api', 'dashboard']).openapi({
      description: 'api: enviada por um sistema (pelo PDI); dashboard: enviada no painel (T9.1).',
    }),
    sentBy: z
      .object({
        sub: z.string().openapi({ description: 'O id da pessoa no Autentica.' }),
        name: z.string().nullable().openapi({ description: 'O seu nome quando enviou.' }),
      })
      .nullable()
      .openapi({ description: 'Quem a enviou do painel; null nas outras e nos envios de teste.' }),
    confidential: z.boolean().openapi({
      description: 'Mensagem confidencial (T9.2): só a pessoa a lê, na sua caixa.',
    }),
    deliveries: z.array(deliveryLineSchema),
  })
  .openapi('AdminNotification');

const pageSchema = z
  .object({ items: z.array(lineSchema), nextCursor: z.string().nullable() })
  .openapi('AdminNotificationPage');

const detailSchema = lineSchema
  .extend({
    events: z.array(
      z.object({
        channel: z.enum(CHANNELS),
        fromStatus: z.enum(DELIVERY_STATUSES).nullable(),
        toStatus: z.enum(DELIVERY_STATUSES),
        providerStatus: z.string().nullable(),
        detail: z.string().nullable(),
        applied: z.boolean(),
        kind: z.enum(['status_change', 'unconfirmed']),
        occurredAt: timestamp,
        recordedAt: timestamp,
        webhook: z
          .object({
            status: z.enum(['pending', 'succeeded', 'failed']),
            attempts: z.array(
              z.object({
                attempt: z.int(),
                startedAt: timestamp,
                durationMs: z.int(),
                responseStatus: z
                  .int()
                  .nullable()
                  .openapi({ description: 'O estado HTTP da resposta; null sem resposta.' }),
                error: z
                  .string()
                  .nullable()
                  .openapi({ description: 'e.g. HTTP_500, TIMEOUT, URL_NOT_ALLOWED.' }),
              }),
            ),
          })
          .nullable()
          .openapi({
            description: 'O webhook que comunicou este evento ao sistema; null se não houve.',
          }),
      }),
    ),
  })
  .openapi('AdminNotificationDetail');

export function registerAdminNotificationRoutes(
  router: Router,
  openapi: OpenAPIRegistry,
  deps: { pool: pg.Pool; recipientHashKey: RecipientHashKey | null },
): void {
  const common = { tags: [ADMIN_TAG], security: ADMIN_SECURITY };

  openapi.registerPath({
    ...common,
    method: 'post',
    path: '/admin/notifications/search',
    summary: 'Pesquisar notificações',
    description:
      'Por sistema, estado, canal, datas e destinatário; mais recentes primeiro, por páginas. ' +
      'Sem conteúdo; destinatários mascarados.',
    request: {
      body: { required: true, content: { 'application/json': { schema: searchBodySchema } } },
    },
    responses: {
      200: { description: 'Uma página.', content: { 'application/json': { schema: pageSchema } } },
      ...adminProblems(),
    },
  });
  router.post('/notifications/search', validate({ body: searchBodySchema }), async (req, res) => {
    res.json(
      await searchNotifications(deps.pool, scopeOf(actorOf(res)), req.body, deps.recipientHashKey),
    );
  });

  openapi.registerPath({
    ...common,
    method: 'get',
    path: '/admin/notifications/{id}',
    summary: 'Consultar uma notificação e os seus eventos',
    request: { params: idParamsSchema },
    responses: {
      200: {
        description: 'A notificação, com cada mudança de estado.',
        content: { 'application/json': { schema: detailSchema } },
      },
      ...adminProblems(),
      404: problemResponse('Não existe, ou é de outra instituição.'),
    },
  });
  router.get('/notifications/:id', validate({ params: idParamsSchema }), async (req, res) => {
    res.json(await findNotificationDetail(deps.pool, scopeOf(actorOf(res)), req.params.id));
  });
}
