/**
 * API process entry point: wires the dependencies, listens, and shuts down gracefully.
 *
 * On SIGTERM (or SIGINT): /health/ready turns 503, the server stops accepting
 * connections and waits for the requests in flight, then pg-boss and the database pool
 * stop, the logs are flushed and the process exits 0. If that takes longer than
 * SHUTDOWN_TIMEOUT_MS, the remaining connections are cut and the process exits 1.
 */
import { createApp } from './app.js';
import { authConfigFromEnv, createAuthenticators } from './auth/index.js';
import { apiDocsEnabled, loadEnvOrExit } from './config/env.js';
import { createPool, databaseCheck } from './db/pool.js';
import { createFeatures } from './features.js';
import { pgApiKeyRepository } from './modules/api-keys/repository.js';
import { deliveryMetrics } from './modules/deliveries/metrics.js';
import { pgNotificationRepository } from './modules/notifications/repository.js';
import { notificationService } from './modules/notifications/service.js';
import { pgSenderLookup } from './modules/senders/repository.js';
import { pgTemplateLookup } from './modules/templates/repository.js';
import { placeholderTemplateService } from './modules/templates/service.js';
import { createLogger, type Logger } from './logging/logger.js';
import { createQueueRuntime, queueCheck } from './queue/boss.js';
import { pgBossDeliveryQueue } from './queue/delivery-queue.js';

/** Below the usual 30 s grace period of container platforms. */
const SHUTDOWN_TIMEOUT_MS = 25_000;

const env = loadEnvOrExit();
const logger = createLogger({ level: env.LOG_LEVEL, service: 'avisa-api' });

const pool = createPool({ databaseUrl: env.DATABASE_URL, applicationName: 'avisa-api', logger });
const queue = createQueueRuntime({
  databaseUrl: env.DATABASE_URL,
  applicationName: 'avisa-api-queue',
  logger,
});

const authConfig = authConfigFromEnv(env);
if (
  env.NODE_ENV === 'production' &&
  authConfig.apiKey.allowedIps === undefined &&
  authConfig.apiKey.gatewaySecret === undefined
) {
  // ADR 0004: without them, a leaked API key works without going through the PDI.
  logger.warn('PDI source checks are off: set PDI_ALLOWED_IPS or PDI_GATEWAY_SECRET');
}
const authenticators = createAuthenticators({
  config: authConfig,
  apiKeys: pgApiKeyRepository(pool),
  logger,
});

const features = createFeatures({
  notifications: notificationService({
    pool,
    notifications: pgNotificationRepository(pool),
    senders: pgSenderLookup(pool),
    templates: pgTemplateLookup(pool),
    // Until T1.5: {{variable}} substitution only.
    templateService: placeholderTemplateService(),
    queue: pgBossDeliveryQueue(queue),
    logger,
    contentRetentionDays: env.CONTENT_RETENTION_DAYS,
    // Exposed by T4.4 (/metrics).
    metrics: deliveryMetrics(),
  }),
});

let shuttingDown = false;

const app = createApp({
  nodeEnv: env.NODE_ENV,
  logger,
  readiness: [databaseCheck(pool), queueCheck(queue)],
  isShuttingDown: () => shuttingDown,
  authenticators,
  features,
  apiDocs: apiDocsEnabled(env),
});

const server = app.listen(env.PORT, (error?: Error) => {
  if (error !== undefined) {
    logger.error('cannot listen', { port: env.PORT, error });
    void exit(logger, 1);
    return;
  }
  logger.info('listening', { port: env.PORT, nodeEnv: env.NODE_ENV });
});
queue.start();

function exit(log: Logger, code: number): Promise<void> {
  // Let the last lines reach stdout before the process ends.
  return new Promise((resolve) => {
    log.on('finish', () => {
      process.exit(code);
    });
    log.end();
    resolve();
  });
}

async function shutdown(reason: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutting down', { reason });

  const deadline = setTimeout(() => {
    logger.error('shutdown took too long; closing the remaining connections', {
      timeoutMs: SHUTDOWN_TIMEOUT_MS,
    });
    server.closeAllConnections();
    void exit(logger, 1);
  }, SHUTDOWN_TIMEOUT_MS);
  deadline.unref();

  try {
    // Stops accepting connections, closes idle keep-alive ones, waits for the rest.
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    await queue.stop();
    await pool.end();
    clearTimeout(deadline);
    logger.info('stopped');
    await exit(logger, 0);
  } catch (error) {
    clearTimeout(deadline);
    logger.error('shutdown failed', { error });
    await exit(logger, 1);
  }
}

process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (error) => {
  logger.error('unhandled promise rejection', { error });
  void shutdown('unhandled promise rejection');
});
process.on('uncaughtException', (error) => {
  logger.error('uncaught exception', { error });
  void shutdown('uncaught exception');
});
