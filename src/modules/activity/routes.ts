/**
 * GET /admin/activity: the deliveries of a period, for Início's charts. Admins see every
 * institution (or one, with institutionId); a manager only their own, whatever they ask.
 */
import type { Router } from 'express';
import type pg from 'pg';
import type { OpenAPIRegistry } from '../../http/openapi.js';
import { z } from '../../http/zod.js';
import { validate } from '../../middleware/validate.js';
import { actorOf, scopeOf } from '../admin/access.js';
import { ADMIN_SECURITY, ADMIN_TAG, adminProblems } from '../admin/openapi.js';
import { CHANNELS } from '../notifications/schemas.js';
import { MAX_REPORT_DAYS } from '../usage/routes.js';
import { activity, addDays, daysBetween, TOP_FAILURES, TOP_SYSTEMS } from './repository.js';

/** Without from and to: the last 7 days, today included. */
export const DEFAULT_DAYS = 7;

const day = z.iso.date({ error: 'Tem de ser uma data AAAA-MM-DD.' });

export const activityQuerySchema = z
  .object({
    from: day
      .optional()
      .openapi({ description: 'Primeiro dia (UTC), incluído. Por omissão, há 6 dias.' }),
    to: day.optional().openapi({ description: 'Último dia (UTC), incluído. Por omissão, hoje.' }),
    institutionId: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .openapi({ description: 'Só esta instituição. Um gestor vê sempre só a sua.' }),
    systemId: z.uuid({ error: 'Tem de ser um UUID.' }).optional(),
  })
  .transform((q) => {
    const to = q.to ?? new Date().toISOString().slice(0, 10);
    return { ...q, to, from: q.from ?? addDays(to, -(DEFAULT_DAYS - 1)) };
  })
  .refine((q) => q.from <= q.to, { path: ['to'], error: 'Tem de ser igual ou posterior a from.' })
  .refine((q) => daysBetween(q.from, q.to) < MAX_REPORT_DAYS, {
    path: ['to'],
    error: `O período tem no máximo ${String(MAX_REPORT_DAYS)} dias.`,
  });

const statusCounts = {
  total: z.int(),
  queued: z.int(),
  sent: z.int().openapi({ description: 'Aceites pelo fornecedor, sem prova de entrega.' }),
  delivered: z.int().openapi({ description: 'Com prova de entrega do fornecedor.' }),
  failed: z.int(),
};

const activitySchema = z
  .object({
    from: z.string(),
    to: z.string(),
    granularity: z.enum(['hour', 'day', 'week']).openapi({
      description: 'Um dia: por hora. Até 92 dias: por dia. Mais: por semana (de segunda).',
    }),
    totals: z.object({
      ...statusCounts,
      smsParts: z.int().openapi({ description: 'Partes de SMS faturadas pela Unitel.' }),
    }),
    previous: z
      .object({
        from: z.string(),
        to: z.string(),
        total: z.int(),
        delivered: z.int(),
        failed: z.int(),
        smsParts: z.int(),
      })
      .openapi({ description: 'O período do mesmo tamanho imediatamente antes.' }),
    channels: z.array(z.object({ channel: z.enum(CHANNELS), ...statusCounts })),
    series: z
      .array(
        z.object({
          start: z.string().openapi({
            description: 'Início do intervalo: AAAA-MM-DDTHH:00:00Z por hora, senão AAAA-MM-DD.',
          }),
          byChannel: z.object({ sms: z.int(), email: z.int(), inapp: z.int() }),
          delivered: z.int(),
          failed: z.int(),
        }),
      )
      .openapi({ description: 'Todos os intervalos do período, também os vazios.' }),
    topSystems: z
      .array(
        z.object({
          system: z.object({
            id: z.uuid(),
            name: z.string(),
            displayName: z.string(),
            institution: z.object({ id: z.string(), name: z.string() }),
          }),
          total: z.int(),
          delivered: z.int(),
          failed: z.int(),
        }),
      )
      .openapi({ description: `Os ${String(TOP_SYSTEMS)} sistemas com mais envios.` }),
    failureReasons: z
      .array(z.object({ code: z.string().nullable(), count: z.int() }))
      .openapi({ description: `Os ${String(TOP_FAILURES)} códigos de erro mais frequentes.` }),
  })
  .openapi('Activity');

export function registerActivityRoutes(
  router: Router,
  openapi: OpenAPIRegistry,
  deps: { pool: pg.Pool },
): void {
  openapi.registerPath({
    method: 'get',
    path: '/admin/activity',
    tags: [ADMIN_TAG],
    security: ADMIN_SECURITY,
    summary: 'Atividade de um período',
    description:
      'As entregas das notificações criadas entre from e to (dias UTC, incluídos): por ' +
      'canal e estado, ao longo do tempo, por sistema e por código de erro, com as partes ' +
      'de SMS faturadas e os totais do período anterior. Com os envios de teste. Um gestor ' +
      'vê só a sua instituição.',
    request: { query: activityQuerySchema },
    responses: {
      200: {
        description: 'A atividade.',
        content: { 'application/json': { schema: activitySchema } },
      },
      ...adminProblems(),
    },
  });
  router.get('/activity', validate({ query: activityQuerySchema }), async (req, res) => {
    res.json(await activity(deps.pool, scopeOf(actorOf(res)), req.query));
  });
}
