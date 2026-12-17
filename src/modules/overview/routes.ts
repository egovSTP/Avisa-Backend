/**
 * GET /admin/overview (T5.4): today at a glance for the dashboard's home page (Início).
 * Admins see every institution; a manager only their own.
 */
import type { Router } from 'express';
import type pg from 'pg';
import type { OpenAPIRegistry } from '../../http/openapi.js';
import { z } from '../../http/zod.js';
import { actorOf, scopeOf } from '../admin/access.js';
import { ADMIN_SECURITY, ADMIN_TAG, adminProblems } from '../admin/openapi.js';
import { CHANNELS } from '../notifications/schemas.js';
import type { LimitDefaults } from '../usage/limits.js';
import { overview } from './repository.js';

const overviewSchema = z
  .object({
    day: z.string().openapi({ description: 'Hoje (UTC), AAAA-MM-DD.', example: '2026-12-15' }),
    channels: z.array(
      z.object({
        channel: z.enum(CHANNELS),
        total: z.int(),
        queued: z.int(),
        sent: z.int(),
        delivered: z.int(),
        failed: z.int(),
        failureRate: z
          .number()
          .nullable()
          .openapi({ description: 'failed / total, de 0 a 1; null sem envios.' }),
      }),
    ),
    alertPercent: z
      .int()
      .openapi({ description: 'A partir desta percentagem, o sistema é listado.' }),
    systemsNearLimit: z.array(
      z.object({
        system: z.object({
          id: z.uuid(),
          name: z.string(),
          displayName: z.string(),
          institution: z.object({ id: z.string(), name: z.string() }),
        }),
        limit: z.enum(['sms-parts-per-day', 'emails-per-day']),
        used: z.int(),
        max: z.int(),
        percent: z.int(),
      }),
    ),
  })
  .openapi('Overview');

export function registerOverviewRoutes(
  router: Router,
  openapi: OpenAPIRegistry,
  deps: { pool: pg.Pool; limits: LimitDefaults },
): void {
  openapi.registerPath({
    method: 'get',
    path: '/admin/overview',
    tags: [ADMIN_TAG],
    security: ADMIN_SECURITY,
    summary: 'Hoje, num relance',
    description:
      'As entregas das notificações de hoje (UTC) por canal e estado, a taxa de falhas, e ' +
      'os sistemas perto dos limites diários. As entregas contam os envios de teste; os ' +
      'limites não. Um gestor vê só a sua ' +
      'instituição.',
    responses: {
      200: {
        description: 'O resumo.',
        content: { 'application/json': { schema: overviewSchema } },
      },
      ...adminProblems(),
    },
  });
  router.get('/overview', async (_req, res) => {
    res.json(await overview(deps.pool, scopeOf(actorOf(res)), deps.limits));
  });
}
