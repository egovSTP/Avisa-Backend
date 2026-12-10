/**
 * GET /health/live   the process is up (no dependency is checked).
 * GET /health/ready  the process can serve requests: the database answers and pg-boss
 *                    has started. 503 problem+json otherwise, and while shutting down.
 *
 * Both stay outside the PDI authentication (ADR 0003): the platform probes them directly.
 */
import { Router } from 'express';
import { ServiceUnavailableError } from '../../http/errors.js';
import { problemResponse, type OpenAPIRegistry } from '../../http/openapi.js';
import type { Logger } from '../../logging/logger.js';
import { liveResponseSchema, readyResponseSchema } from './schemas.js';
import { checkReadiness, type ReadinessCheck } from './service.js';

export interface HealthDeps {
  logger: Logger;
  readiness: readonly ReadinessCheck[];
  isShuttingDown: () => boolean;
}

export function healthRouter(deps: HealthDeps, openapi: OpenAPIRegistry): Router {
  const router = Router();

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  openapi.registerPath({
    method: 'get',
    path: '/health/live',
    tags: ['Saúde'],
    summary: 'O processo está a correr',
    responses: {
      200: { description: 'Sim.', content: { 'application/json': { schema: liveResponseSchema } } },
    },
  });
  router.get('/live', (_req, res) => {
    res.json({ status: 'ok' });
  });

  openapi.registerPath({
    method: 'get',
    path: '/health/ready',
    tags: ['Saúde'],
    summary: 'O serviço pode receber pedidos',
    description: 'A base de dados responde e a fila (pg-boss) está iniciada.',
    responses: {
      200: {
        description: 'Pronto.',
        content: { 'application/json': { schema: readyResponseSchema } },
      },
      503: problemResponse('Uma dependência não está disponível, ou o serviço está a encerrar.'),
    },
  });
  router.get('/ready', async (_req, res) => {
    if (deps.isShuttingDown()) {
      throw new ServiceUnavailableError('O serviço está a encerrar.');
    }
    const report = await checkReadiness(deps.readiness);
    if (!report.ready) {
      for (const failure of report.failures) {
        deps.logger.warn('readiness check failed', { check: failure.name, error: failure.error });
      }
      throw new ServiceUnavailableError('Uma ou mais dependências não estão disponíveis.', {
        extensions: { checks: report.checks },
      });
    }
    res.json({ status: 'ok', checks: report.checks });
  });

  return router;
}
