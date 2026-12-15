/**
 * /admin/institutions (T4.1): the cache of the Institutions API. Read by both profiles
 * (a manager: their own institution only); refreshed and given a default e-mail sender
 * by admins. Institutions are never created or edited in Avisa.
 */
import type { Router } from 'express';
import type pg from 'pg';
import { NotFoundError } from '../../http/errors.js';
import { problemResponse, type OpenAPIRegistry } from '../../http/openapi.js';
import { z } from '../../http/zod.js';
import { validate } from '../../middleware/validate.js';
import { actorOf, adminOnly, scopeOf } from '../admin/access.js';
import { ADMIN_SECURITY, ADMIN_TAG, adminProblems } from '../admin/openapi.js';
import { timestamp, uuidParam } from '../admin/schemas.js';
import type { SenderAdminService } from '../senders/admin.js';
import { findInstitution, listInstitutions } from './repository.js';
import type { InstitutionSync } from './sync.js';

const institutionParamsSchema = z.object({ id: z.string().min(1).max(200) });

const institutionQuerySchema = z.object({
  search: z.string().trim().min(1).max(100).optional(),
  status: z.string().trim().min(1).max(50).optional().openapi({ example: 'active' }),
});

const institutionSchema = z
  .object({
    id: z.string().openapi({ description: 'O id na API de instituições (claim InstitutionId).' }),
    name: z.string(),
    acronym: z.string().nullable(),
    status: z.string().openapi({ description: 'active, ou inactive quando deixou de constar.' }),
    codeUg: z.string().nullable().openapi({ description: 'Código da Unidade de Gestão.' }),
    ministryName: z.string().nullable(),
    syncedAt: timestamp,
    defaultEmailSender: z
      .object({ id: z.uuid(), address: z.string(), active: z.boolean() })
      .nullable(),
    systemCount: z.int(),
  })
  .openapi('Institution');

const defaultSenderBodySchema = z
  .strictObject({
    emailSenderId: uuidParam.nullable().openapi({
      description: 'Um remetente ativo; null: os sistemas usam o do Avisa.',
    }),
  })
  .openapi('InstitutionDefaultEmailSender');

const syncResultSchema = z
  .object({
    listed: z.int(),
    inserted: z.int(),
    updated: z.int(),
    deactivated: z.int(),
    unchanged: z.int(),
  })
  .openapi('InstitutionSyncResult');

export function registerInstitutionRoutes(
  router: Router,
  openapi: OpenAPIRegistry,
  deps: { pool: pg.Pool; sync: InstitutionSync; senders: SenderAdminService },
): void {
  const { pool } = deps;

  openapi.registerPath({
    method: 'get',
    path: '/admin/institutions',
    tags: [ADMIN_TAG],
    summary: 'Listar instituições',
    description: 'Da cópia local da API de instituições. Um gestor vê só a sua.',
    security: ADMIN_SECURITY,
    request: { query: institutionQuerySchema },
    responses: {
      200: {
        description: 'As instituições.',
        content: { 'application/json': { schema: z.array(institutionSchema) } },
      },
      ...adminProblems(),
    },
  });
  router.get('/institutions', validate({ query: institutionQuerySchema }), async (req, res) => {
    res.json(await listInstitutions(pool, scopeOf(actorOf(res)), req.query));
  });

  openapi.registerPath({
    method: 'post',
    path: '/admin/institutions/sync',
    tags: [ADMIN_TAG],
    summary: 'Atualizar a lista de instituições agora',
    description:
      'Lê a API de instituições e atualiza a cópia local: novas, alteradas e as que deixaram ' +
      'de constar (ficam inactive). Também corre todos os dias, sozinha.',
    security: ADMIN_SECURITY,
    responses: {
      200: {
        description: 'Atualizada.',
        content: { 'application/json': { schema: syncResultSchema } },
      },
      ...adminProblems({ write: true }),
      409: problemResponse('Já está a decorrer uma atualização.'),
      503: problemResponse('A API de instituições não respondeu, ou não está configurada.'),
    },
  });
  router.post('/institutions/sync', adminOnly(), async (_req, res) => {
    res.json(await deps.sync.run(actorOf(res)));
  });

  openapi.registerPath({
    method: 'get',
    path: '/admin/institutions/{id}',
    tags: [ADMIN_TAG],
    summary: 'Consultar uma instituição',
    security: ADMIN_SECURITY,
    request: { params: institutionParamsSchema },
    responses: {
      200: {
        description: 'A instituição.',
        content: { 'application/json': { schema: institutionSchema } },
      },
      ...adminProblems(),
      404: problemResponse('Não existe, ou é de outra instituição.'),
    },
  });
  router.get(
    '/institutions/:id',
    validate({ params: institutionParamsSchema }),
    async (req, res) => {
      const institution = await findInstitution(pool, scopeOf(actorOf(res)), req.params.id);
      if (institution === null) {
        throw new NotFoundError('Não existe nenhuma instituição com este identificador.');
      }
      res.json(institution);
    },
  );

  openapi.registerPath({
    method: 'put',
    path: '/admin/institutions/{id}/default-email-sender',
    tags: [ADMIN_TAG],
    summary: 'Definir o remetente de e-mail da instituição',
    description: 'Usado pelos sistemas da instituição que não têm remetente próprio.',
    security: ADMIN_SECURITY,
    request: {
      params: institutionParamsSchema,
      body: {
        required: true,
        content: { 'application/json': { schema: defaultSenderBodySchema } },
      },
    },
    responses: {
      200: {
        description: 'Definido.',
        content: { 'application/json': { schema: institutionSchema } },
      },
      ...adminProblems({ write: true }),
      404: problemResponse('Não existe.'),
    },
  });
  router.put(
    '/institutions/:id/default-email-sender',
    adminOnly(),
    validate({ params: institutionParamsSchema, body: defaultSenderBodySchema }),
    async (req, res) => {
      const actor = actorOf(res);
      await deps.senders.setInstitutionDefaultEmailSender(
        actor,
        req.params.id,
        req.body.emailSenderId,
      );
      res.json(await findInstitution(pool, scopeOf(actor), req.params.id));
    },
  );
}
