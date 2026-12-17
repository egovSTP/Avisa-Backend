/**
 * Builds the Express app without listening, so tests drive it with supertest and
 * server.ts decides where it runs. Everything it needs is passed in.
 *
 * Order matters:
 *   helmet, request id, request log      every request
 *   GET /health/*, GET /openapi.json     public: outside authentication
 *   GET /metrics                         Prometheus, with METRICS_TOKEN (ADR 0009); 404
 *                                        without one. Not in the OpenAPI document.
 *   GET /docs                            public, when apiDocs is on: Swagger UI for /openapi.json
 *   GET /docs/integracao                 the same, for what other systems integrate with
 *                                        (the PDI's paths only)
 *   /auth/*                              the Avisa-Frontend login (ADR 0006): these routes
 *                                        create, read and end the session themselves
 *   each feature, at its basePath        authenticator for its access (ADR 0004), then
 *                                        express.json, then its routes
 *   404, error handler                   problem+json for everything that goes wrong
 *
 * Authentication runs before the body is parsed, so an anonymous caller cannot make
 * Avisa read a body at all.
 */
import express, { Router } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import type { Access, Authenticators } from './auth/authenticators.js';
import type { Env } from './config/env.js';
import {
  buildOpenApiDocument,
  createOpenApiRegistry,
  type OpenAPIRegistry,
} from './http/openapi.js';
import { integrationDefinition } from './http/pdi-definition.js';
import type { Logger } from './logging/logger.js';
import { errorHandler, notFound } from './middleware/error-handler.js';
import { requestId } from './middleware/request-id.js';
import { requestLogger } from './middleware/request-logger.js';
import { authRouter, type AuthRouterDeps } from './modules/auth/routes.js';
import { healthRouter } from './modules/health/routes.js';
import type { ReadinessCheck } from './modules/health/service.js';
import { METRICS_PATH, metricsAccess } from './modules/metrics/auth.js';
import type { Metrics } from './modules/metrics/registry.js';
import { UnauthorizedError } from './http/errors.js';

export const BODY_LIMIT = '256kb';

/**
 * A feature module: mounts its routes and describes them in the OpenAPI document.
 * Its router is mounted at basePath behind the authenticator for access, so every
 * route of the feature is authenticated; routes inside are relative to basePath
 * (OpenAPI paths are not: register them in full).
 */
export interface Feature {
  /** e.g. /notifications. Two features must not share one. */
  basePath: `/${string}`;
  access: Access;
  register(router: Router, openapi: OpenAPIRegistry): void;
}

export interface AppDeps {
  nodeEnv: Env['NODE_ENV'];
  logger: Logger;
  readiness: readonly ReadinessCheck[];
  /** True once shutdown has begun: /health/ready then answers 503. */
  isShuttingDown?: () => boolean;
  /** One authenticator per access; createAuthenticators() in production. */
  authenticators: Authenticators;
  features?: readonly Feature[];
  /** The /auth routes; without a service they answer 503. */
  auth?: Omit<AuthRouterDeps, 'logger'>;
  /** Serve Swagger UI at /docs (apiDocsEnabled(env) in the server). Default: off. */
  apiDocs?: boolean;
  /** GET /metrics for Prometheus; without a token it answers 404 (ADR 0009). */
  metrics?: { metrics: Metrics; token: string | undefined };
}

export const OPENAPI_PATH = '/openapi.json';
export const DOCS_PATH = '/docs';
export const INTEGRATION_DOCS_PATH = '/docs/integracao';

export function createApp(deps: AppDeps): express.Express {
  const app = express();
  app.disable('x-powered-by');
  // Deep query objects (a[b][c]=1) are not part of any Avisa API.
  app.set('query parser', 'simple');

  app.use(helmet());
  app.use(requestId());
  app.use(requestLogger(deps.logger));

  const openapi = createOpenApiRegistry();

  app.use(
    '/health',
    healthRouter(
      {
        logger: deps.logger,
        readiness: deps.readiness,
        isShuttingDown: deps.isShuttingDown ?? (() => false),
      },
      openapi,
    ),
  );

  const metrics = deps.metrics;
  if (metrics !== undefined) {
    app.get(METRICS_PATH, (req, res, next) => {
      const access = metricsAccess(metrics.token, req.get('authorization'));
      if (access === 'off') {
        next();
        return;
      }
      res.set('Cache-Control', 'no-store');
      if (access === 'unauthorized') {
        next(
          new UnauthorizedError('Credenciais de métricas em falta ou inválidas.', {
            headers: { 'WWW-Authenticate': 'Bearer realm="avisa-metrics"' },
          }),
        );
        return;
      }
      metrics.metrics.render().then(
        (body) => {
          res.type(metrics.metrics.contentType).send(body);
        },
        (error: unknown) => {
          next(error);
        },
      );
    });
  }

  app.use('/auth', authRouter({ ...deps.auth, logger: deps.logger }, openapi));

  const api = Router();
  for (const feature of deps.features ?? []) {
    const router = Router();
    router.use(deps.authenticators[feature.access]);
    router.use(express.json({ limit: BODY_LIMIT }));
    feature.register(router, openapi);
    api.use(feature.basePath, router);
  }

  // Built once every feature has registered its paths.
  const document = buildOpenApiDocument(openapi);
  app.get(OPENAPI_PATH, (_req, res) => {
    res.json(document);
  });

  if (deps.apiDocs === true) {
    // Static Swagger UI that loads the document above; it sends no credential on its own.
    // "Try it out" calls the API like any client, so they still need an API key or token.
    // The integration view first: /docs would otherwise answer for /docs/integracao too.
    const integration = integrationDefinition(document as unknown as Record<string, unknown>);
    app.use(
      INTEGRATION_DOCS_PATH,
      swaggerUi.serveFiles(integration),
      swaggerUi.setup(integration, {
        customSiteTitle: 'Avisa — integração',
        swaggerOptions: { persistAuthorization: false },
      }),
    );
    app.use(
      DOCS_PATH,
      swaggerUi.serveFiles(undefined, { swaggerOptions: { url: OPENAPI_PATH } }),
      swaggerUi.setup(undefined, {
        customSiteTitle: 'Avisa — API',
        swaggerOptions: { url: OPENAPI_PATH, persistAuthorization: false },
      }),
    );
  }

  app.use(api);
  app.use(notFound());
  app.use(errorHandler({ logger: deps.logger, nodeEnv: deps.nodeEnv, bodyLimit: '256 KB' }));

  return app;
}
