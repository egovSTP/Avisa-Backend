/**
 * The exposed API for State systems, through the PDI with their API key (ADR 0004):
 *
 *   POST /notifications       accept a notification: 202, or the original on a repeat
 *   GET  /notifications/{id}  where each channel stands; only the caller's own (404)
 */
import type { Request, RequestHandler } from 'express';
import type { Feature } from '../../app.js';
import { requireSystem } from '../../auth/guards.js';
import type { SystemPrincipal } from '../../auth/principal.js';
import { ForbiddenError, UnauthorizedError, ValidationError } from '../../http/errors.js';
import { problemResponse } from '../../http/openapi.js';
import { parseWithPtMessages, toFieldErrors } from '../../http/problem.js';
import { z } from '../../http/zod.js';
import { validate } from '../../middleware/validate.js';
import {
  createNotificationBodySchema,
  idempotencyKeySchema,
  notificationAcceptedSchema,
  notificationParamsSchema,
  notificationViewSchema,
} from './schemas.js';
import type { NotificationService } from './service.js';

export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';
/** Set on a 202 that returns a notification accepted earlier with the same key. */
export const REPLAYED_HEADER = 'Idempotent-Replayed';

declare module 'express-serve-static-core' {
  interface Locals {
    idempotencyKey?: string;
  }
}

/** requireSystem() has run; this narrows the type for the handler. */
function systemOf(req: Pick<Request, 'principal'>): SystemPrincipal {
  const principal = req.principal;
  if (principal === undefined) throw new UnauthorizedError('O pedido não está autenticado.');
  if (principal.kind !== 'system') {
    throw new ForbiddenError('Esta operação está reservada a sistemas registados no Avisa.');
  }
  return principal;
}

function idempotencyKey(): RequestHandler {
  return (req, res, next) => {
    const result = parseWithPtMessages(idempotencyKeySchema, req.get(IDEMPOTENCY_KEY_HEADER));
    if (!result.success) {
      throw new ValidationError(
        toFieldErrors(result.error, 'header').map((error) => ({
          ...error,
          pointer: `/${IDEMPOTENCY_KEY_HEADER}`,
        })),
      );
    }
    res.locals.idempotencyKey = result.data;
    next();
  };
}

/**
 * Relative to the request URL, so it stays right behind the PDI, whose public path
 * (…/avisa/1.0.0/notifications) is not Avisa's own.
 */
function locationOf(id: string): string {
  return `notifications/${id}`;
}

export function notificationsFeature(service: NotificationService): Feature {
  return {
    basePath: '/notifications',
    access: 'pdi',
    register(router, openapi) {
      router.use(requireSystem());

      openapi.registerComponent('securitySchemes', 'ApiKey', {
        type: 'apiKey',
        in: 'header',
        name: 'X-API-Key',
        description: 'A chave de API que o Avisa emitiu para o sistema (enviada através do PDI).',
      });
      const security = [{ ApiKey: [] }];
      const authProblems = {
        401: problemResponse('Sem chave de API, ou a chave não é válida.'),
        403: problemResponse('O pedido não veio do PDI, ou o sistema não está ativo.'),
      };

      openapi.registerPath({
        method: 'post',
        path: '/notifications',
        tags: ['Notificações'],
        summary: 'Enviar uma notificação',
        description:
          'Valida, guarda e põe em fila uma notificação (um envio por canal), e responde 202 ' +
          'sem esperar pelo envio. Repetir o pedido com a mesma Idempotency-Key devolve a ' +
          'notificação original e não envia nada de novo (nem conta para os limites); a mesma ' +
          'chave com outro pedido dá 409. Acima de um limite do sistema, 429 com Retry-After.',
        security,
        request: {
          headers: z.object({
            'Idempotency-Key': idempotencyKeySchema.openapi({
              description: 'Única por notificação, escolhida pelo sistema (8 a 128 caracteres).',
              example: 'govpay-recibo-2026-0042',
            }),
          }),
          body: {
            required: true,
            content: { 'application/json': { schema: createNotificationBodySchema } },
          },
        },
        responses: {
          202: {
            description:
              'Aceite (ou já aceite antes com a mesma chave: cabeçalho Idempotent-Replayed).',
            headers: {
              Location: {
                description: 'Onde consultar a notificação.',
                schema: { type: 'string' },
              },
              [REPLAYED_HEADER]: {
                description: 'true quando a resposta é a de um pedido anterior.',
                schema: { type: 'string', enum: ['true'] },
              },
            },
            content: { 'application/json': { schema: notificationAcceptedSchema } },
          },
          400: problemResponse('O pedido não é válido; errors indica cada campo.'),
          ...authProblems,
          409: problemResponse('A Idempotency-Key já foi usada para um pedido diferente.'),
          429: {
            ...problemResponse(
              'Um limite do sistema foi atingido: limit diz qual (requests-per-minute, ' +
                'messages-per-recipient-per-hour, sms-parts-per-day ou emails-per-day), max o ' +
                'valor e retryAfter os segundos de espera. Nada foi guardado; repetir o pedido ' +
                'com a mesma Idempotency-Key depois de Retry-After é seguro.',
            ),
            headers: {
              'Retry-After': {
                description: 'Segundos até o pedido poder ser aceite.',
                schema: { type: 'integer' },
              },
            },
          },
          503: problemResponse('A fila de envio não está disponível; repita mais tarde.'),
        },
      });
      router.post(
        '/',
        idempotencyKey(),
        validate({ body: createNotificationBodySchema }),
        async (req, res) => {
          const key = res.locals.idempotencyKey;
          if (key === undefined) throw new Error('idempotencyKey() did not run');
          const { notification, replayed } = await service.submit(systemOf(req), key, req.body);
          res.status(202).location(locationOf(notification.id));
          if (replayed) res.set(REPLAYED_HEADER, 'true');
          res.json(notification);
        },
      );

      openapi.registerPath({
        method: 'get',
        path: '/notifications/{id}',
        tags: ['Notificações'],
        summary: 'Consultar uma notificação',
        description:
          'O estado de cada canal, com as datas, as tentativas, as partes de SMS e o último ' +
          'erro. Só as notificações do próprio sistema; o conteúdo nunca é devolvido.',
        security,
        request: { params: notificationParamsSchema },
        responses: {
          200: {
            description: 'A notificação.',
            content: { 'application/json': { schema: notificationViewSchema } },
          },
          400: problemResponse('O id não é um UUID.'),
          ...authProblems,
          404: problemResponse('Não existe, ou é de outro sistema.'),
        },
      });
      router.get('/:id', validate({ params: notificationParamsSchema }), async (req, res) => {
        res.json(await service.get(systemOf(req), req.params.id));
      });
    },
  };
}
