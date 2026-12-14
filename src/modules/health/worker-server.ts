/**
 * The worker's own health endpoints, on WORKER_HEALTH_PORT (the worker serves no API):
 *
 *   GET /health/live   the process is up.
 *   GET /health/ready  the database answers, pg-boss has started and the SMTP login
 *                      works (when e-mail goes through SMTP). 503 problem+json otherwise,
 *                      and while shutting down.
 *
 * The same answers as the API's /health (routes.ts), so the platform probes both alike.
 * An SMTP problem makes the worker not ready; the API stays ready and e-mails wait in
 * their queue.
 */
import { createServer, type Server } from 'node:http';
import { PROBLEM_CONTENT_TYPE } from '../../http/problem.js';
import type { Logger } from '../../logging/logger.js';
import { checkReadiness, type ReadinessCheck } from './service.js';

export interface WorkerHealthDeps {
  logger: Logger;
  readiness: readonly ReadinessCheck[];
  isShuttingDown: () => boolean;
  /** Per-check timeout; default CHECK_TIMEOUT_MS. */
  timeoutMs?: number;
}

function unavailable(detail: string, checks?: Record<string, string>) {
  return {
    type: 'urn:avisa:problem:service-unavailable',
    title: 'Serviço indisponível',
    status: 503,
    detail,
    ...(checks === undefined ? {} : { checks }),
  };
}

export function workerHealthServer(deps: WorkerHealthDeps): Server {
  return createServer((req, res) => {
    const send = (status: number, body: unknown, type = 'application/json') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const path = (req.url ?? '').split('?')[0];
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(405, { status: 405 });
      return;
    }
    if (path === '/health/live') {
      send(200, { status: 'ok' });
      return;
    }
    if (path !== '/health/ready') {
      send(404, { status: 404 });
      return;
    }
    if (deps.isShuttingDown()) {
      send(503, unavailable('O serviço está a encerrar.'), PROBLEM_CONTENT_TYPE);
      return;
    }
    checkReadiness(deps.readiness, deps.timeoutMs)
      .then((report) => {
        if (report.ready) {
          send(200, { status: 'ok', checks: report.checks });
          return;
        }
        for (const failure of report.failures) {
          deps.logger.warn('readiness check failed', { check: failure.name, error: failure.error });
        }
        send(
          503,
          unavailable('Uma ou mais dependências não estão disponíveis.', report.checks),
          PROBLEM_CONTENT_TYPE,
        );
      })
      .catch((error: unknown) => {
        deps.logger.error('readiness check crashed', { error });
        send(503, unavailable('Erro ao verificar as dependências.'), PROBLEM_CONTENT_TYPE);
      });
  });
}
