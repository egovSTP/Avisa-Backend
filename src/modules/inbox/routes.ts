/**
 * /me (T6.3): a person's own inbox.
 *
 *   GET    /me/notifications                list, newest first (cursor pagination)
 *   GET    /me/notifications/unread-count   {count, bySystem}: cheap enough to poll
 *   POST   /me/notifications/{id}/read      mark as read (idempotent)
 *   POST   /me/notifications/read-all       all, or one system's
 *   DELETE /me/notifications/{id}           remove from the inbox (the row stays)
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
import { ForbiddenError } from '../../http/errors.js';
import { problemResponse } from '../../http/openapi.js';
import { validate } from '../../middleware/validate.js';
import {
  inboxItemParamsSchema,
  inboxListQuerySchema,
  inboxPageSchema,
  ME_TAG,
  readAllBodySchema,
  readAllResultSchema,
  unreadCountSchema,
} from './schemas.js';
import type { MeInboxService } from './service.js';

/** requireUser() has run; this narrows the type for the handler. */
function userOf(req: Pick<Request, 'principal'>): UserPrincipal {
  const principal = principalOf(req as Request);
  if (principal.kind !== 'user') {
    throw new ForbiddenError('Esta operação está reservada a utilizadores.');
  }
  return principal;
}

export function meFeature(service: MeInboxService): Feature {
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
