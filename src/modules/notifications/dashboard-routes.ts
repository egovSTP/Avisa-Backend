/**
 * Sending from the dashboard (T9.1, ADR 0011), behind the session cookie and the
 * anti-CSRF check every /admin write has (ADR 0006):
 *
 *   POST /admin/notifications          send on behalf of a system: 202, as POST /notifications
 *   POST /admin/notifications/preview  free text per channel, as it would arrive
 *
 * The scope, the rules and what is stored: dashboard.ts. The answers carry no content.
 */
import type { Router } from 'express';
import { problemResponse, type OpenAPIRegistry } from '../../http/openapi.js';
import { z } from '../../http/zod.js';
import { validate } from '../../middleware/validate.js';
import { actorOf } from '../admin/access.js';
import { ADMIN_SECURITY, ADMIN_TAG, adminProblems } from '../admin/openapi.js';
import { uuidParam } from '../admin/schemas.js';
import type { DashboardSends } from './dashboard.js';
import { REPLAYED_HEADER } from './routes.js';
import { dashboardSendBodySchema, notificationAcceptedSchema, textSchema } from './schemas.js';

const previewBodySchema = z
  .strictObject({
    systemId: uuidParam.openapi({ description: 'O sistema: o seu nome e logótipo no e-mail.' }),
    confidential: z
      .boolean()
      .optional()
      .openapi({
        description:
          'Mensagem confidencial: SMS e e-mail mostram o aviso fixo que o Avisa envia, com a ' +
          'ligação para a caixa, em vez de text.sms e dos campos de e-mail.',
      }),
    text: textSchema,
  })
  .openapi('DashboardPreviewRequest');

const previewSchema = z
  .object({
    sms: z
      .object({
        text: z.string().openapi({ description: 'Como será enviado: GSM-7, sem acentos.' }),
        characters: z.int(),
        parts: z.int(),
        maxParts: z.int(),
        fits: z.boolean().openapi({ description: 'false: o envio seria recusado (400).' }),
      })
      .optional(),
    email: z
      .object({ subject: z.string(), html: z.string(), text: z.string() })
      .optional()
      .openapi({
        description:
          'No layout comum, como chegaria; só com emailSubject e o corpo. Mostrar num iframe ' +
          'isolado.',
      }),
    inapp: z
      .object({ title: z.string().nullable(), body: z.string(), link: z.string().nullable() })
      .optional(),
  })
  .openapi('DashboardPreview');

export function registerDashboardSendRoutes(
  router: Router,
  openapi: OpenAPIRegistry,
  sends: DashboardSends,
): void {
  const common = { tags: [ADMIN_TAG], security: ADMIN_SECURITY };
  const scopeProblems = {
    ...adminProblems(),
    403: problemResponse(
      'Sem perfil de administrador ou de gestor; um gestor que escolhe um sistema de outra ' +
        'instituição; ou pedido de outra origem.',
    ),
    404: problemResponse('O sistema não existe.'),
  };

  openapi.registerPath({
    ...common,
    method: 'post',
    path: '/admin/notifications',
    summary: 'Enviar uma notificação em nome de um sistema',
    description:
      'Como POST /notifications, em nome de um sistema que o seu perfil pode gerir (um ' +
      'administrador: qualquer um; um gestor: os da sua instituição). As mesmas regras, ' +
      'remetentes, modelos e limites do sistema. A notificação fica registada como enviada ' +
      'do painel, por si. Repetir o pedido com a mesma idempotencyKey devolve a notificação ' +
      'já aceite, sem enviar de novo. O sistema não recebe webhooks destes envios.',
    request: {
      body: {
        required: true,
        content: { 'application/json': { schema: dashboardSendBodySchema } },
      },
    },
    responses: {
      202: {
        description:
          'Aceite (ou já aceite antes com a mesma chave: cabeçalho Idempotent-Replayed).',
        headers: {
          Location: { description: 'A notificação no painel.', schema: { type: 'string' } },
          [REPLAYED_HEADER]: {
            description: 'true quando a resposta é a de um pedido anterior.',
            schema: { type: 'string', enum: ['true'] },
          },
        },
        content: { 'application/json': { schema: notificationAcceptedSchema } },
      },
      ...scopeProblems,
      409: problemResponse(
        'A chave já foi usada para um pedido diferente, ou o sistema não está ativo.',
      ),
      429: problemResponse('Um limite do sistema foi atingido; Retry-After diz quando.'),
      503: problemResponse('A fila de envio não está disponível; repita mais tarde.'),
    },
  });
  router.post('/notifications', validate({ body: dashboardSendBodySchema }), async (req, res) => {
    const { notification, replayed } = await sends.send(actorOf(res), req.body);
    // Relative to /admin/notifications: the detail, GET /admin/notifications/{id}.
    res.status(202).location(`notifications/${notification.id}`);
    if (replayed) res.set(REPLAYED_HEADER, 'true');
    res.json(notification);
  });

  openapi.registerPath({
    ...common,
    method: 'post',
    path: '/admin/notifications/preview',
    summary: 'Pré-visualizar um texto livre',
    description:
      'Cada canal com texto, como chegaria: a SMS em GSM-7 com as suas partes, o e-mail no ' +
      'layout comum com o nome e o logótipo do sistema, a notificação na aplicação. Não ' +
      'guarda nem envia nada.',
    request: {
      body: { required: true, content: { 'application/json': { schema: previewBodySchema } } },
    },
    responses: {
      200: {
        description: 'A pré-visualização.',
        content: { 'application/json': { schema: previewSchema } },
      },
      ...scopeProblems,
    },
  });
  router.post('/notifications/preview', validate({ body: previewBodySchema }), async (req, res) => {
    res.json(await sends.preview(actorOf(res), req.body));
  });
}
