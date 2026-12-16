/**
 * /me (T6.3): a person's own inbox.
 *
 *   GET    /me/notifications                list, newest first (cursor pagination)
 *   GET    /me/notifications/unread-count   {count, bySystem}: cheap enough to poll
 *   POST   /me/notifications/{id}/read      mark as read (idempotent)
 *   POST   /me/notifications/read-all       all, or one system's
 *   GET    /me/notifications/{id}           one item; a confidential one with its content,
 *                                           for its owner on Avisa-Frontend (T9.2)
 *   DELETE /me/notifications/{id}           remove from the inbox (the row stays)
 *   GET    /me/notifications/stream         new items as they arrive, Server-Sent Events
 *                                           (T6.4, stream.ts)
 *
 * Two callers (the `me` access, src/auth/me-auth.ts): Avisa-Frontend with its session,
 * and a State portal's backend with its API key and the person's Autentica token, which
 * then sees only what its own system sent. Another person's item answers 404, never 403.
 * Responses carry personal content: Cache-Control no-store.
 */
import type { Request } from 'express';
import type { Feature } from '../../app.js';
import { requireUser } from '../../auth/guards.js';
import { USER_TOKEN_HEADER } from '../../auth/me-auth.js';
import { principalOf, type UserPrincipal } from '../../auth/principal.js';
import { BadRequestError, ForbiddenError } from '../../http/errors.js';
import { problemResponse } from '../../http/openapi.js';
import { z } from '../../http/zod.js';
import { validate } from '../../middleware/validate.js';
import {
  inboxItemParamsSchema,
  inboxItemSchema,
  inboxListQuerySchema,
  inboxPageSchema,
  ME_TAG,
  readAllBodySchema,
  readAllResultSchema,
  unreadCountSchema,
} from './schemas.js';
import type { MeInboxService } from './service.js';
import type { InboxStreams } from './stream.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** requireUser() has run; this narrows the type for the handler. */
function userOf(req: Pick<Request, 'principal'>): UserPrincipal {
  const principal = principalOf(req as Request);
  if (principal.kind !== 'user') {
    throw new ForbiddenError('Esta operação está reservada a utilizadores.');
  }
  return principal;
}

/** streams: the real-time hub (T6.4); without it the stream route is not mounted. */
export function meFeature(service: MeInboxService, streams?: InboxStreams): Feature {
  return {
    basePath: '/me',
    access: 'me',
    register(router, openapi) {
      router.use(requireUser());
      router.use((_req, res, next) => {
        res.set('Cache-Control', 'no-store');
        next();
      });

      openapi.registerComponent('securitySchemes', 'UserToken', {
        type: 'apiKey',
        in: 'header',
        name: USER_TOKEN_HEADER,
        description:
          'Portais do Estado (pelo PDI, com a sua X-API-Key): o access token que o Autentica ' +
          'emitiu ao cliente do portal para a pessoa. A pessoa é o sub do token; o portal só ' +
          'vê o que o seu sistema enviou.',
      });
      const security: Record<string, string[]>[] = [{ Session: [] }, { ApiKey: [], UserToken: [] }];
      const problems = {
        400: problemResponse('O pedido não é válido; errors indica cada campo.'),
        401: problemResponse('Sem sessão, ou sem token do utilizador válido.'),
        403: problemResponse(
          'Pedido de outra origem, ou sistema sem cliente do Autentica registado no Avisa.',
        ),
        503: problemResponse('Não foi possível validar o token neste momento.'),
      };
      const notFound = { 404: problemResponse('Não existe na caixa desta pessoa.') };

      openapi.registerPath({
        method: 'get',
        path: '/me/notifications',
        tags: [ME_TAG],
        summary: 'A caixa de notificações',
        description:
          'As notificações da pessoa, das mais recentes para as mais antigas, sem as ' +
          'removidas. A paginação por cursor é estável: notificações que chegam entretanto ' +
          'não deslocam as páginas seguintes.',
        security,
        request: { query: inboxListQuerySchema },
        responses: {
          200: {
            description: 'Uma página.',
            content: { 'application/json': { schema: inboxPageSchema } },
          },
          ...problems,
        },
      });
      router.get('/notifications', validate({ query: inboxListQuerySchema }), async (req, res) => {
        res.json(await service.list(userOf(req), req.query));
      });

      openapi.registerPath({
        method: 'get',
        path: '/me/notifications/unread-count',
        tags: [ME_TAG],
        summary: 'Quantas notificações estão por ler',
        description: 'O total e por sistema. Pensado para ser consultado a cada 30 segundos.',
        security,
        responses: {
          200: {
            description: 'As contagens.',
            content: { 'application/json': { schema: unreadCountSchema } },
          },
          ...problems,
        },
      });
      router.get('/notifications/unread-count', async (req, res) => {
        res.json(await service.unreadCount(userOf(req)));
      });

      if (streams !== undefined) {
        openapi.registerPath({
          method: 'get',
          path: '/me/notifications/stream',
          tags: [ME_TAG],
          summary: 'Novas notificações em tempo real',
          description:
            'Server-Sent Events. Evento «notification»: a notificação, como na lista; o id ' +
            'do evento é o da notificação. Evento «unread-count»: as contagens, no início e ' +
            'depois de cada notificação. Um comentário de heartbeat a intervalos regulares. ' +
            'Ao voltar a ligar com Last-Event-ID, chegam primeiro as notificações posteriores ' +
            '(as mais recentes, até um limite). A ligação fecha quando a sessão ou o token ' +
            'expiram: o cliente volta a ligar com credenciais válidas.',
          security,
          request: {
            headers: z.object({
              'Last-Event-ID': z.uuid().optional().openapi({
                description: 'O id do último evento «notification» recebido.',
              }),
            }),
          },
          responses: {
            200: {
              description: 'O fluxo de eventos.',
              content: { 'text/event-stream': { schema: z.string() } },
            },
            ...problems,
          },
        });
        router.get('/notifications/stream', (req, res) => {
          const user = userOf(req);
          const lastEventId = req.get('Last-Event-ID')?.trim();
          if (lastEventId !== undefined && lastEventId !== '' && !UUID.test(lastEventId)) {
            throw new BadRequestError('O cabeçalho Last-Event-ID não é o id de uma notificação.');
          }
          streams.open(
            req,
            res,
            user,
            lastEventId === undefined || lastEventId === '' ? undefined : lastEventId.toLowerCase(),
          );
        });
      }

      openapi.registerPath({
        method: 'post',
        path: '/me/notifications/read-all',
        tags: [ME_TAG],
        summary: 'Marcar todas como lidas',
        description: 'Todas, ou só as de um sistema.',
        security,
        request: {
          body: {
            required: false,
            content: { 'application/json': { schema: readAllBodySchema } },
          },
        },
        responses: {
          200: {
            description: 'Quantas passaram a lidas.',
            content: { 'application/json': { schema: readAllResultSchema } },
          },
          ...problems,
        },
      });
      router.post(
        '/notifications/read-all',
        validate({ body: readAllBodySchema }),
        async (req, res) => {
          res.json({ updated: await service.markAllRead(userOf(req), req.body?.system) });
        },
      );

      openapi.registerPath({
        method: 'post',
        path: '/me/notifications/{id}/read',
        tags: [ME_TAG],
        summary: 'Marcar como lida',
        description: 'Repetir o pedido não muda nada: a data de leitura é a primeira.',
        security,
        request: { params: inboxItemParamsSchema },
        responses: { 204: { description: 'Lida.' }, ...problems, ...notFound },
      });
      router.post(
        '/notifications/:id/read',
        validate({ params: inboxItemParamsSchema }),
        async (req, res) => {
          await service.markRead(userOf(req), req.params.id);
          res.status(204).end();
        },
      );

      openapi.registerPath({
        method: 'get',
        path: '/me/notifications/{id}',
        tags: [ME_TAG],
        summary: 'Uma notificação',
        description:
          'Como na lista. Uma mensagem confidencial vem aqui com o conteúdo (título, texto, ' +
          'ligação), só para a própria pessoa com a sessão do Avisa; a primeira abertura fica ' +
          'registada (openedAt) e a mensagem passa a lida. Pelos portais do Estado, uma ' +
          'mensagem confidencial vem sempre sem conteúdo.',
        security,
        request: { params: inboxItemParamsSchema },
        responses: {
          200: {
            description: 'A notificação.',
            content: { 'application/json': { schema: inboxItemSchema } },
          },
          ...problems,
          ...notFound,
          503: problemResponse(
            'Não foi possível validar o token, ou abrir a mensagem confidencial, neste momento.',
          ),
        },
      });
      router.get(
        '/notifications/:id',
        validate({ params: inboxItemParamsSchema }),
        async (req, res) => {
          res.json(await service.open(userOf(req), req.params.id));
        },
      );

      openapi.registerPath({
        method: 'delete',
        path: '/me/notifications/{id}',
        tags: [ME_TAG],
        summary: 'Remover da caixa',
        description:
          'Deixa de aparecer na caixa e nas contagens. Repetir o pedido responde 204 de novo.',
        security,
        request: { params: inboxItemParamsSchema },
        responses: { 204: { description: 'Removida.' }, ...problems, ...notFound },
      });
      router.delete(
        '/notifications/:id',
        validate({ params: inboxItemParamsSchema }),
        async (req, res) => {
          await service.remove(userOf(req), req.params.id);
          res.status(204).end();
        },
      );
    },
  };
}
