/**
 * The worker's own health endpoints, on WORKER_HEALTH_PORT (the worker serves no API):
 *
 *   GET /health/live   the process is up.
 *   GET /health/ready  the database answers, pg-boss has started and the SMTP login
 *                      works (when e-mail goes through SMTP). 503 problem+json otherwise,
 *                      and while shutting down.
 *
 *   GET /health/email-rate
 *                      the hourly e-mail rate (T3.2), as JSON: slots used in the last hour,
 *                      the budget, the time to the next free slot, the cooldown and the
 *                      e-mails waiting. The same for every instance (it reads the database).
 *                      404 when this worker does not work e-mail. Under /health, which
 *                      CLAUDE.md rule 1 leaves unauthenticated, on the worker's internal port
 *                      (never exposed publicly). The same numbers are gauges in /metrics.
 *
 *   GET /metrics       Prometheus metrics (T4.4), with METRICS_TOKEN as a bearer token
 *                      (ADR 0009); 404 without a token configured.
 *
 * The same answers as the API's /health (routes.ts), so the platform probes both alike.
 * An SMTP problem makes the worker not ready; the API stays ready and e-mails wait in
 * their queue.
 */
import { createServer, type Server } from 'node:http';
import { PROBLEM_CONTENT_TYPE } from '../../http/problem.js';
import type { EmailRateStatus } from '../../channels/email/rate-gate.js';
import type { Logger } from '../../logging/logger.js';
import { METRICS_PATH, metricsAccess } from '../metrics/auth.js';
import type { Metrics } from '../metrics/registry.js';
import { checkReadiness, type ReadinessCheck } from './service.js';

export interface WorkerHealthDeps {
  logger: Logger;
  readiness: readonly ReadinessCheck[];
  isShuttingDown: () => boolean;
  /** Per-check timeout; default CHECK_TIMEOUT_MS. */
  timeoutMs?: number;
  /** The e-mail rate status; absent when this worker does not work e-mail. */
  emailRate?: () => Promise<EmailRateStatus>;
  /** GET /metrics; without a token it answers 404 (ADR 0009). */
  metrics?: { metrics: Metrics; token: string | undefined };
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

type Send = (status: number, body: unknown, type?: string) => void;

function serveEmailRate(deps: WorkerHealthDeps, send: Send): void {
  if (deps.emailRate === undefined) {
    send(404, { status: 404 });
    return;
  }
  deps
    .emailRate()
    .then((status) => {
      send(200, status);
    })
    .catch((error: unknown) => {
      deps.logger.error('cannot read the e-mail rate status', { error });
      send(
        503,
        unavailable('Não foi possível ler as métricas de envio de e-mail.'),
        PROBLEM_CONTENT_TYPE,
      );
    });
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
    if (path === METRICS_PATH && deps.metrics !== undefined) {
      const { metrics, token } = deps.metrics;
      const access = metricsAccess(token, req.headers.authorization);
      if (access === 'off') {
        send(404, { status: 404 });
        return;
      }
      if (access === 'unauthorized') {
        res.writeHead(401, {
          'Content-Type': PROBLEM_CONTENT_TYPE,
          'Cache-Control': 'no-store',
          'WWW-Authenticate': 'Bearer realm="avisa-metrics"',
        });
        res.end(
          JSON.stringify({
            type: 'urn:avisa:problem:unauthorized',
            title: 'Autenticação necessária',
            status: 401,
            detail: 'Credenciais de métricas em falta ou inválidas.',
          }),
        );
        return;
      }
      metrics.render().then(
        (body) => {
          res.writeHead(200, { 'Content-Type': metrics.contentType, 'Cache-Control': 'no-store' });
          res.end(body);
        },
        (error: unknown) => {
          deps.logger.error('cannot render the metrics', { error });
          send(503, unavailable('Não foi possível ler as métricas.'), PROBLEM_CONTENT_TYPE);
        },
      );
      return;
    }
    if (path === '/health/email-rate') {
      serveEmailRate(deps, send);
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
