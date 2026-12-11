/**
 * Builds the Express app without listening, so tests drive it with supertest and
 * server.ts decides where it runs. Everything it needs is passed in.
 *
 * Order matters:
 *   helmet, request id, request log      every request
 *   GET /health/*, GET /openapi.json     public: outside authentication
 *   each feature, at its basePath        authenticator for its access (ADR 0004), then
 *                                        express.json, then its routes
 *   404, error handler                   problem+json for everything that goes wrong
 *
 * Authentication runs before the body is parsed, so an anonymous caller cannot make
 * Avisa read a body at all.
 */
import express, { Router } from 'express';
import helmet from 'helmet';
import type { Access, Authenticators } from './auth/authenticators.js';
import type { Env } from './config/env.js';
import {
  buildOpenApiDocument,
  createOpenApiRegistry,
  type OpenAPIRegistry,
} from './http/openapi.js';
import type { Logger } from './logging/logger.js';
import { errorHandler, notFound } from './middleware/error-handler.js';
import { requestId } from './middleware/request-id.js';
import { requestLogger } from './middleware/request-logger.js';
import { healthRouter } from './modules/health/routes.js';
import type { ReadinessCheck } from './modules/health/service.js';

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
}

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
  app.get('/openapi.json', (_req, res) => {
    res.json(document);
  });

  app.use(api);
  app.use(notFound());
  app.use(errorHandler({ logger: deps.logger, nodeEnv: deps.nodeEnv, bodyLimit: '256 KB' }));

  return app;
}
