/**
 * /admin/systems (T4.1). Admins write; managers read their own institution's systems
 * (another's is 404). API keys and webhook secrets are shown once, when issued.
 */
import type { Router } from 'express';
import type { OpenAPIRegistry } from '../../http/openapi.js';
import { problemResponse } from '../../http/openapi.js';
import { NotFoundError } from '../../http/errors.js';
import { z } from '../../http/zod.js';
import { validate } from '../../middleware/validate.js';
import { actorOf, adminOnly, scopeOf } from '../admin/access.js';
import { idParamsSchema } from '../admin/schemas.js';
import type { ApiKeySummary } from '../api-keys/repository.js';
import { findSystem, listSystems, type SystemRecord } from './repository.js';
import {
  apiKeyParamsSchema,
  apiKeySchema,
  assignSmsSenderBodySchema,
  createSystemBodySchema,
  issueApiKeyBodySchema,
  issuedApiKeySchema,
  issuedWebhookSecretSchema,
  rotateSecretBodySchema,
  systemQuerySchema,
  systemSchema,
  systemSmsSenderParamsSchema,
  systemSummarySchema,
  updateSystemBodySchema,
  webhookSecretSchema,
} from './schemas.js';
import type { SystemService } from './service.js';
import type pg from 'pg';
import type { Scope } from '../admin/access.js';
import { ADMIN_SECURITY, ADMIN_TAG, adminProblems } from '../admin/openapi.js';

function keyView(key: ApiKeySummary, now = new Date()) {
  const state =
    key.revokedAt !== null
      ? 'revoked'
      : key.expiresAt !== null && key.expiresAt <= now
        ? 'expired'
        : 'active';
  return {
    id: key.id,
    prefix: key.prefix,
    label: key.label,
    state,
    createdAt: key.createdAt,
    expiresAt: key.expiresAt,
    lastUsedAt: key.lastUsedAt,
    revokedAt: key.revokedAt,
  };
}

async function systemOr404(pool: pg.Pool, scope: Scope, id: string): Promise<SystemRecord> {
  const system = await findSystem(pool, scope, id);
  if (system === null) throw new NotFoundError('Não existe nenhum sistema com este identificador.');
  return system;
}

export function registerSystemRoutes(
  router: Router,
  openapi: OpenAPIRegistry,
  deps: { pool: pg.Pool; systems: SystemService },
): void {
  const { pool, systems } = deps;
  const path = (suffix = '') => `/admin/systems${suffix}`;
  const json = <T extends z.ZodType>(schema: T, description: string) => ({
    description,
    content: { 'application/json': { schema } },
  });
  const body = <T extends z.ZodType>(schema: T) => ({
    required: true,
    content: { 'application/json': { schema } },
  });

  openapi.registerPath({
    method: 'get',
    path: path(),
    tags: [ADMIN_TAG],
    summary: 'Listar sistemas',
    description: 'Todos (administrador) ou os da instituição do gestor.',
    security: ADMIN_SECURITY,
    request: { query: systemQuerySchema },
    responses: { 200: json(z.array(systemSummarySchema), 'Os sistemas.'), ...adminProblems() },
  });
  router.get('/systems', validate({ query: systemQuerySchema }), async (req, res) => {
    res.json(await listSystems(pool, scopeOf(actorOf(res)), req.query));
  });

  openapi.registerPath({
    method: 'post',
    path: path(),
    tags: [ADMIN_TAG],
    summary: 'Criar um sistema',
    security: ADMIN_SECURITY,
    request: { body: body(createSystemBodySchema) },
    responses: {
      201: json(systemSchema, 'Criado.'),
      ...adminProblems({ write: true }),
      409: problemResponse('Nome ou aplicação do PDI já usados.'),
    },
  });
  router.post(
    '/systems',
    adminOnly(),
    validate({ body: createSystemBodySchema }),
    async (req, res) => {
      const created = await systems.create(actorOf(res), req.body);
      res.status(201).location(`systems/${created.id}`).json(created);
    },
  );

  openapi.registerPath({
    method: 'get',
    path: path('/{id}'),
    tags: [ADMIN_TAG],
    summary: 'Consultar um sistema',
    description: 'Com os remetentes atribuídos e o remetente de e-mail efetivo.',
    security: ADMIN_SECURITY,
    request: { params: idParamsSchema },
    responses: {
      200: json(systemSchema, 'O sistema.'),
      ...adminProblems(),
      404: problemResponse('Não existe, ou é de outra instituição.'),
    },
  });
  router.get('/systems/:id', validate({ params: idParamsSchema }), async (req, res) => {
    res.json(await systemOr404(pool, scopeOf(actorOf(res)), req.params.id));
  });

  openapi.registerPath({
    method: 'patch',
    path: path('/{id}'),
    tags: [ADMIN_TAG],
    summary: 'Alterar um sistema',
    description:
      'Só os campos enviados. Inclui ativar e suspender (status), remetentes e limites. ' +
      'retired é definitivo.',
    security: ADMIN_SECURITY,
    request: { params: idParamsSchema, body: body(updateSystemBodySchema) },
    responses: {
      200: json(systemSchema, 'Alterado.'),
      ...adminProblems({ write: true }),
      404: problemResponse('Não existe.'),
      409: problemResponse('Retirado, ou aplicação do PDI já usada.'),
    },
  });
  router.patch(
    '/systems/:id',
    adminOnly(),
    validate({ params: idParamsSchema, body: updateSystemBodySchema }),
    async (req, res) => {
      res.json(await systems.update(actorOf(res), req.params.id, req.body));
    },
  );

  // --- SMS senders of a system ---------------------------------------------------------

  openapi.registerPath({
    method: 'put',
    path: path('/{id}/sms-senders/{smsSenderId}'),
    tags: [ADMIN_TAG],
    summary: 'Atribuir um remetente SMS ao sistema',
    security: ADMIN_SECURITY,
    request: { params: systemSmsSenderParamsSchema, body: body(assignSmsSenderBodySchema) },
    responses: {
      200: json(systemSchema, 'Atribuído.'),
      ...adminProblems({ write: true }),
      404: problemResponse('O sistema ou o remetente não existem.'),
      409: problemResponse('O remetente está desativado.'),
    },
  });
  router.put(
    '/systems/:id/sms-senders/:smsSenderId',
    adminOnly(),
    validate({ params: systemSmsSenderParamsSchema, body: assignSmsSenderBodySchema }),
    async (req, res) => {
      res.json(
        await systems.assignSmsSender(
          actorOf(res),
          req.params.id,
          req.params.smsSenderId,
          req.body.default,
        ),
      );
    },
  );

  openapi.registerPath({
    method: 'delete',
    path: path('/{id}/sms-senders/{smsSenderId}'),
    tags: [ADMIN_TAG],
    summary: 'Retirar um remetente SMS do sistema',
    security: ADMIN_SECURITY,
    request: { params: systemSmsSenderParamsSchema },
    responses: {
      200: json(systemSchema, 'Retirado.'),
      ...adminProblems({ write: true }),
      404: problemResponse('Não está atribuído.'),
      409: problemResponse('É o remetente predefinido do sistema.'),
    },
  });
  router.delete(
    '/systems/:id/sms-senders/:smsSenderId',
    adminOnly(),
    validate({ params: systemSmsSenderParamsSchema }),
    async (req, res) => {
      res.json(
        await systems.unassignSmsSender(actorOf(res), req.params.id, req.params.smsSenderId),
      );
    },
  );

  // --- webhook secrets ------------------------------------------------------------------

  openapi.registerPath({
    method: 'get',
    path: path('/{id}/webhook-secrets'),
    tags: [ADMIN_TAG],
    summary: 'Listar os segredos de webhook do sistema',
    description: 'Só os prefixos e as datas; nunca o segredo.',
    security: ADMIN_SECURITY,
    request: { params: idParamsSchema },
    responses: {
      200: json(z.array(webhookSecretSchema), 'Os segredos.'),
      ...adminProblems(),
      404: problemResponse('Não existe, ou é de outra instituição.'),
    },
  });
  router.get(
    '/systems/:id/webhook-secrets',
    validate({ params: idParamsSchema }),
    async (req, res) => {
      const system = await systemOr404(pool, scopeOf(actorOf(res)), req.params.id);
      res.json(await systems.listWebhookSecrets(system));
    },
  );

  openapi.registerPath({
    method: 'post',
    path: path('/{id}/webhook-secrets/rotate'),
    tags: [ADMIN_TAG],
    summary: 'Gerar um segredo de webhook novo',
    description:
      'Devolve o segredo novo uma única vez. O anterior continua a assinar durante ' +
      'graceHours, para o sistema trocar sem perder webhooks.',
    security: ADMIN_SECURITY,
    request: { params: idParamsSchema, body: body(rotateSecretBodySchema) },
    responses: {
      201: json(issuedWebhookSecretSchema, 'O segredo novo, mostrado só agora.'),
      ...adminProblems({ write: true }),
      404: problemResponse('Não existe.'),
      409: problemResponse('Sistema retirado, ou WEBHOOK_SECRETS_KEY por definir.'),
    },
  });
  router.post(
    '/systems/:id/webhook-secrets/rotate',
    adminOnly(),
    validate({ params: idParamsSchema, body: rotateSecretBodySchema }),
    async (req, res) => {
      const system = await systemOr404(pool, scopeOf(actorOf(res)), req.params.id);
      const issued = await systems.rotateWebhookSecret(actorOf(res), system, req.body.graceHours);
      res.status(201).set('Cache-Control', 'no-store').json({
        prefix: issued.prefix,
        createdAt: issued.createdAt,
        expiresAt: issued.expiresAt,
        secret: issued.secret,
      });
    },
  );

  // --- API keys -------------------------------------------------------------------------

  openapi.registerPath({
    method: 'get',
    path: path('/{id}/api-keys'),
    tags: [ADMIN_TAG],
    summary: 'Listar as chaves de API do sistema',
    description: 'Prefixo, descrição, estado, validade e último uso; nunca a chave.',
    security: ADMIN_SECURITY,
    request: { params: idParamsSchema },
    responses: {
      200: json(z.array(apiKeySchema), 'As chaves.'),
      ...adminProblems(),
      404: problemResponse('Não existe, ou é de outra instituição.'),
    },
  });
  router.get('/systems/:id/api-keys', validate({ params: idParamsSchema }), async (req, res) => {
    const system = await systemOr404(pool, scopeOf(actorOf(res)), req.params.id);
    res.json((await systems.listApiKeys(system)).map((key) => keyView(key)));
  });

  openapi.registerPath({
    method: 'post',
    path: path('/{id}/api-keys'),
    tags: [ADMIN_TAG],
    summary: 'Emitir uma chave de API',
    description: 'Devolve a chave uma única vez: o Avisa guarda apenas o hash.',
    security: ADMIN_SECURITY,
    request: { params: idParamsSchema, body: body(issueApiKeyBodySchema) },
    responses: {
      201: json(issuedApiKeySchema, 'A chave, mostrada só agora.'),
      ...adminProblems({ write: true }),
      404: problemResponse('Não existe.'),
      409: problemResponse('O sistema foi retirado.'),
    },
  });
  router.post(
    '/systems/:id/api-keys',
    adminOnly(),
    validate({ params: idParamsSchema, body: issueApiKeyBodySchema }),
    async (req, res) => {
      const system = await systemOr404(pool, scopeOf(actorOf(res)), req.params.id);
      const issued = await systems.issueApiKey(actorOf(res), system, {
        label: req.body.label,
        ...(req.body.expiresAt === undefined ? {} : { expiresAt: req.body.expiresAt }),
      });
      res
        .status(201)
        .set('Cache-Control', 'no-store')
        .json({ ...keyView(issued), key: issued.key });
    },
  );

  openapi.registerPath({
    method: 'post',
    path: path('/{id}/api-keys/{keyId}/revoke'),
    tags: [ADMIN_TAG],
    summary: 'Revogar uma chave de API',
    description: 'Recusada logo a seguir: o pedido seguinte com ela recebe 401.',
    security: ADMIN_SECURITY,
    request: { params: apiKeyParamsSchema },
    responses: {
      204: { description: 'Revogada.' },
      ...adminProblems({ write: true }),
      404: problemResponse('O sistema não tem nenhuma chave ativa com este id.'),
    },
  });
  router.post(
    '/systems/:id/api-keys/:keyId/revoke',
    adminOnly(),
    validate({ params: apiKeyParamsSchema }),
    async (req, res) => {
      const system = await systemOr404(pool, scopeOf(actorOf(res)), req.params.id);
      await systems.revokeApiKey(actorOf(res), system, req.params.keyId);
      res.status(204).end();
    },
  );
}
