/**
 * /admin/audit: the admin audit log, who changed what in the admin API and the CLI.
 *
 *   GET /admin/audit        search, newest first, by pages (keyset cursor)
 *   GET /admin/audit/{id}   one entry
 *
 * Admins see every entry. A manager sees only the entries of their institution's targets
 * (their systems, templates, keys...), whatever institutionId they ask for; the rest are
 * 404. Reading the log is not itself audited: it changes nothing.
 */
import type { Router } from 'express';
import type pg from 'pg';
import { problemResponse, type OpenAPIRegistry } from '../../http/openapi.js';
import { z } from '../../http/zod.js';
import { validate } from '../../middleware/validate.js';
import { actorOf, scopeOf } from '../admin/access.js';
import { ADMIN_SECURITY, ADMIN_TAG, adminProblems } from '../admin/openapi.js';
import { timestamp } from '../admin/schemas.js';
import { findAuditEntry, isAuditId, searchAudit } from './repository.js';

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

const instant = z.iso
  .datetime({ offset: true, error: 'Tem de ser uma data e hora ISO 8601.' })
  .transform((value) => new Date(value));

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max, `Até ${String(max)} caracteres.`);

export const auditQuerySchema = z
  .object({
    from: instant.optional().openapi({ description: 'Desde este instante, incluído.' }),
    to: instant.optional().openapi({ description: 'Até este instante, excluído.' }),
    actorSub: text(200)
      .optional()
      .openapi({ description: 'Só as alterações desta pessoa (o seu id no Autentica).' }),
    action: text(100)
      .optional()
      .openapi({ description: 'Só esta ação, e.g. system.update ou template.publish.' }),
    targetType: text(100)
      .optional()
      .openapi({ description: 'Só este tipo de alvo, e.g. system, template, api-key.' }),
    targetId: text(200).optional().openapi({ description: 'Só este alvo (com targetType).' }),
    institutionId: text(200)
      .optional()
      .openapi({ description: 'Só esta instituição. Um gestor vê sempre só a sua.' }),
    limit: z.coerce
      .number()
      .int('Tem de ser um número inteiro.')
      .min(1, 'No mínimo 1.')
      .max(MAX_PAGE_SIZE, `No máximo ${String(MAX_PAGE_SIZE)}.`)
      .default(DEFAULT_PAGE_SIZE)
      .openapi({
        type: 'integer',
        minimum: 1,
        maximum: MAX_PAGE_SIZE,
        default: DEFAULT_PAGE_SIZE,
      }),
    cursor: z
      .string()
      .max(200)
      .optional()
      .openapi({ description: 'O nextCursor da página anterior.' }),
  })
  .refine((q) => q.from === undefined || q.to === undefined || q.from < q.to, {
    path: ['to'],
    error: 'Tem de ser posterior a from.',
  });

const auditParamsSchema = z.object({
  id: z.string().refine(isAuditId, { error: 'Tem de ser o id de um registo de auditoria.' }),
});

const entrySchema = z
  .object({
    id: z.string().openapi({ description: 'O id do registo (inteiro, em texto).' }),
    occurredAt: timestamp,
    actor: z.object({
      sub: z.string().openapi({ description: 'O id da pessoa no Autentica, ou cli:<utilizador>.' }),
      name: z
        .string()
        .nullable()
        .openapi({
          description:
            'O seu nome quando fez a alteração; nos registos antigos, o último que o Avisa ' +
            'conhece desta pessoa. null para a CLI ou quando não há nenhum.',
        }),
      profile: z.enum(['admin', 'institution-manager', 'cli']),
    }),
    action: z.string().openapi({ example: 'system.update' }),
    target: z.object({
      type: z.string().openapi({ example: 'system' }),
      id: z.string().nullable(),
      name: z
        .string()
        .nullable()
        .openapi({
          description:
            'O nome atual do alvo: o do sistema, a chave do modelo e o seu sistema, o ' +
            'remetente, a instituição. null quando não tem nome.',
          example: 'GovPay',
        }),
    }),
    institution: z
      .object({ id: z.string(), name: z.string().nullable() })
      .nullable()
      .openapi({ description: 'A instituição do alvo; null quando é de todo o Avisa.' }),
    diff: z.record(z.string(), z.unknown()).openapi({
      description:
        'Os campos alterados, { campo: { from, to } }. Nunca uma chave, segredo ou hash; ' +
        'o endereço de um cidadão vem mascarado.',
    }),
    requestId: z
      .string()
      .nullable()
      .openapi({ description: 'O id do pedido, para cruzar com os logs.' }),
  })
  .openapi('AuditEntry');

const pageSchema = z
  .object({ items: z.array(entrySchema), nextCursor: z.string().nullable() })
  .openapi('AuditPage');

export function registerAuditRoutes(
  router: Router,
  openapi: OpenAPIRegistry,
  deps: { pool: pg.Pool },
): void {
  openapi.registerPath({
    method: 'get',
    path: '/admin/audit',
    tags: [ADMIN_TAG],
    security: ADMIN_SECURITY,
    summary: 'Registo de auditoria',
    description:
      'Quem alterou o quê no painel e na CLI, do mais recente para o mais antigo, por ' +
      'páginas. Um administrador vê tudo; um gestor só o que é da sua instituição.',
    request: { query: auditQuerySchema },
    responses: {
      200: {
        description: 'Uma página do registo.',
        content: { 'application/json': { schema: pageSchema } },
      },
      ...adminProblems(),
    },
  });
  router.get('/audit', validate({ query: auditQuerySchema }), async (req, res) => {
    res.json(await searchAudit(deps.pool, scopeOf(actorOf(res)), req.query));
  });

  openapi.registerPath({
    method: 'get',
    path: '/admin/audit/{id}',
    tags: [ADMIN_TAG],
    security: ADMIN_SECURITY,
    summary: 'Um registo de auditoria',
    request: { params: auditParamsSchema },
    responses: {
      200: {
        description: 'O registo.',
        content: { 'application/json': { schema: entrySchema } },
      },
      ...adminProblems(),
      404: problemResponse('Não existe, ou é de outra instituição.'),
    },
  });
  router.get('/audit/:id', validate({ params: auditParamsSchema }), async (req, res) => {
    res.json(await findAuditEntry(deps.pool, scopeOf(actorOf(res)), req.params.id));
  });
}
