/**
 * API process entry point: wires the dependencies, listens, and shuts down gracefully.
 *
 * On SIGTERM (or SIGINT): /health/ready turns 503, the inbox streams end (their clients
 * reconnect to another instance), the server stops accepting connections and waits for
 * the requests in flight, then the inbox listener, pg-boss and the database pool
 * stop, the logs are flushed and the process exits 0. If that takes longer than
 * SHUTDOWN_TIMEOUT_MS, the remaining connections are cut and the process exits 1.
 */
import type { PgBoss } from 'pg-boss';
import { createApp } from './app.js';
import { authConfigFromEnv, createAuthenticators, remoteKeySet } from './auth/index.js';
import { createOidcClient } from './auth/oidc.js';
import { apiDocsEnabled, loadEnvOrExit } from './config/env.js';
import { createPool, databaseCheck } from './db/pool.js';
import { createFeatures } from './features.js';
import { inboxListener } from './modules/inbox/listener.js';
import { pgMeInboxRepository } from './modules/inbox/me-repository.js';
import { meInboxService } from './modules/inbox/service.js';
import { inboxStreams } from './modules/inbox/stream.js';
import { pgApiKeyRepository } from './modules/api-keys/repository.js';
import { pgSessionRepository } from './modules/auth/repository.js';
import { authService, type AuthService } from './modules/auth/service.js';
import { deliveryEventBus } from './modules/deliveries/events.js';
import { deliveryMetrics } from './modules/deliveries/metrics.js';
import { deliveryStateMachine } from './modules/deliveries/state-machine.js';
import {
  keycloakAdminClient,
  keycloakAdminConfigFromEnv,
} from './modules/groups/keycloak-admin.js';
import { dashboardSends } from './modules/notifications/dashboard.js';
import { pgNotificationRepository } from './modules/notifications/repository.js';
import { peopleService } from './modules/people/service.js';
import { contentKeyringFromEnv } from './modules/confidential/content-cipher.js';
import { inboxPageUrl } from './modules/confidential/notice.js';
import { notificationService } from './modules/notifications/service.js';
import { parseRecipientHashKey } from './modules/retention/recipient-hash.js';
import { limitDefaultsFromEnv, usageLimits } from './modules/usage/limits.js';
import {
  institutionApiClient,
  institutionApiConfigFromEnv,
} from './modules/institutions/client.js';
import { ALL_INSTITUTIONS } from './modules/admin/access.js';
import { findInstitution } from './modules/institutions/repository.js';
import { institutionSync } from './modules/institutions/sync.js';
import { senderAdminService } from './modules/senders/admin.js';
import { systemService } from './modules/systems/service.js';
import { templateAdminService } from './modules/templates/admin.js';
import { parseMasterKey } from './modules/webhooks/secrets.js';
import { webhookSecretService } from './modules/webhooks/secret-service.js';
import { pgSenderLookup } from './modules/senders/repository.js';
import { pgSuppressionLookup } from './modules/suppressions/repository.js';
import { pgTemplateLookup } from './modules/templates/repository.js';
import { templateService } from './modules/templates/service.js';
import { webhookRecorder } from './modules/webhooks/recorder.js';
import { pgWebhookRepository } from './modules/webhooks/repository.js';
import { createLogger, type Logger } from './logging/logger.js';
import { createMetrics } from './modules/metrics/registry.js';
import { createQueueRuntime, queueCheck } from './queue/boss.js';
import { pgBossDeliveryQueue } from './queue/delivery-queue.js';
import { pgBossWebhookQueue } from './queue/webhook-queue.js';

/** Below the usual 30 s grace period of container platforms. */
const SHUTDOWN_TIMEOUT_MS = 25_000;
/** How often expired sessions and logout-token entries are deleted. */
const SESSION_PURGE_INTERVAL_MS = 15 * 60_000;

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
// The Avisa-Frontend login (ADR 0006). Without its configuration, /auth and the
// frontend access answer 503; the exposed API works the same.
const login = authConfig.login;
// Autentica's signing keys, fetched and cached once: the login callback and the
// person's token a State portal forwards on /me (T6.3) are both checked against them.
const autenticaKeys = remoteKeySet(authConfig.autenticaJwksUrl);
const sessions = pgSessionRepository(pool, {
  idleMinutes: login?.idleMinutes ?? 30,
  absoluteMinutes: login?.absoluteMinutes ?? 600,
});
let auth: AuthService | undefined;
if (login === undefined) {
  logger.warn(
    'Avisa-Frontend login is off: set FRONTEND_URL, AUTENTICA_CLIENT_SECRET, SESSION_SECRET',
  );
} else {
  auth = authService({
    oidc: createOidcClient(
      {
        issuer: authConfig.autentica.issuer,
        clientId: authConfig.autentica.clientId,
        clientSecret: login.clientSecret,
        redirectUri: login.redirectUri,
        scope: login.scope,
        allowInsecureRequests: login.allowInsecureRequests,
      },
      logger,
    ),
    sessions,
    login,
    autentica: authConfig.autentica,
    roles: authConfig.roles,
    keys: autenticaKeys,
    findInstitution: (id) => findInstitution(pool, ALL_INSTITUTIONS, id),
    logger,
  });
}
const authenticators = createAuthenticators({
  config: authConfig,
  apiKeys: pgApiKeyRepository(pool),
  sessions,
  keys: autenticaKeys,
  logger,
});

// Counted by the state machine and the notification service; served at /metrics (T4.4).
const metrics = deliveryMetrics();
// The API changes a delivery's status only to fail an e-mail to a suppressed address at
// once (T3.3); its webhook is recorded in the same transaction, as in the worker.
const stateMachine = deliveryStateMachine({
  pool,
  events: deliveryEventBus(logger),
  metrics,
  logger,
  inTransaction: [webhookRecorder(pgWebhookRepository(), pgBossWebhookQueue(queue))],
});

// Confidential messages (T9.2, ADR 0011). Without the key they are refused (503).
const contentKeyring = contentKeyringFromEnv(env);
if (contentKeyring === null) {
  logger.warn('CONTENT_ENCRYPTION_KEY is not set: confidential messages are refused');
} else {
  logger.info('confidential content key', {
    keyId: contentKeyring.current.id,
    previousKeyIds: contentKeyring.previous.map((key) => key.id),
  });
}

// The Avisa inbox page (T9.2, T9.4): the confidential notice's link, and a confidential
// item's link in /me, so a portal's bell sends the person there to read it.
const confidentialInboxUrl =
  env.FRONTEND_URL === undefined ? null : inboxPageUrl(env.FRONTEND_URL, env.INBOX_PAGE_PATH);

const notifications = notificationService({
  pool,
  notifications: pgNotificationRepository(pool),
  senders: pgSenderLookup(pool),
  templates: pgTemplateLookup(pool),
  templateService: templateService(),
  queue: pgBossDeliveryQueue(queue),
  suppressions: pgSuppressionLookup(pool),
  stateMachine,
  logger,
  contentRetentionDays: env.CONTENT_RETENTION_DAYS,
  smsMaxParts: env.SMS_MAX_PARTS,
  inappLinkDomains: env.INAPP_LINK_DOMAINS,
  // Group recipients (T6.2): the worker resolves them with the same credentials.
  groupsEnabled: env.AUTENTICA_ADMIN_CLIENT_ID !== undefined,
  // Confidential messages (T9.2): sealed with CONTENT_ENCRYPTION_KEY, purged sooner.
  contentKeyring,
  confidentialRetentionDays: env.CONFIDENTIAL_RETENTION_DAYS,
  inboxPageUrl: confidentialInboxUrl,
  metrics,
  limits: usageLimits({ defaults: limitDefaultsFromEnv(env), logger }),
});

// The inbox (T6.3) and its real time (T6.4): new items reach this instance through its
// LISTEN connection on avisa_inbox, whichever worker stored them.
const inbox = meInboxService(pgMeInboxRepository(pool), {
  contentKeyring,
  inboxPageUrl: confidentialInboxUrl,
  logger,
});
const streams = inboxStreams({
  service: inbox,
  config: {
    heartbeatMs: env.INBOX_STREAM_HEARTBEAT_SECONDS * 1_000,
    maxPerUser: env.INBOX_STREAM_MAX_PER_USER,
    resumeLimit: env.INBOX_STREAM_RESUME_LIMIT,
  },
  logger,
  // Logout and back-channel logout delete the row; expiry is the stream's own timer.
  sessionLive: async (key) => (await sessions.find(key)) !== undefined,
});
const listener = inboxListener({
  databaseUrl: env.DATABASE_URL,
  applicationName: 'avisa-api-inbox',
  logger,
  onNotice: (notice) => {
    streams.notify(notice);
  },
  onConnected: () => {
    streams.resync();
  },
});

// The admin API (T4.1), behind the Avisa-Frontend session.
const keycloakAdmin = keycloakAdminConfigFromEnv(env);
if (keycloakAdmin === null) {
  logger.warn('AUTENTICA_ADMIN_CLIENT_ID is not set: the dashboard cannot find people by e-mail');
}
const peopleDirectory = keycloakAdmin === null ? null : keycloakAdminClient(keycloakAdmin);
const institutionApi = institutionApiConfigFromEnv(env);
if (institutionApi === null) {
  logger.warn(
    'INSTITUTION_API_KEY, PDI_CONSUMER_KEY and PDI_CONSUMER_SECRET are not set: an admin ' +
      'cannot refresh the institutions list',
  );
}
const features = createFeatures({
  notifications,
  inbox,
  inboxStreams: streams,
  admin: {
    pool,
    roles: authConfig.roles,
    institutions: institutionSync({
      pool,
      source: institutionApi === null ? null : institutionApiClient(institutionApi),
      logger,
    }),
    systems: systemService({
      pool,
      webhookSecrets: webhookSecretService(
        pool,
        env.WEBHOOK_SECRETS_KEY === undefined ? undefined : parseMasterKey(env.WEBHOOK_SECRETS_KEY),
      ),
    }),
    senders: senderAdminService({ pool, allowedDomains: env.EMAIL_SENDER_ALLOWED_DOMAINS }),
    templates: templateAdminService({
      pool,
      notifications,
      testSendDailyLimit: env.ADMIN_TEST_SEND_DAILY_LIMIT,
    }),
    testSendDailyLimit: env.ADMIN_TEST_SEND_DAILY_LIMIT,
    limits: limitDefaultsFromEnv(env),
    recipientHashKey:
      env.RECIPIENT_HASH_KEY === undefined ? null : parseRecipientHashKey(env.RECIPIENT_HASH_KEY),
    // Sends from the dashboard (T9.1): the API's rules, on behalf of a system in scope.
    dashboardSends: dashboardSends({
      pool,
      notifications,
      smsMaxParts: env.SMS_MAX_PARTS,
      // A confidential message's person, and their address, from Autentica (T9.2).
      directory: peopleDirectory,
      institutionAttribute: env.AUTENTICA_INSTITUTION_ATTRIBUTE,
      inboxPageUrl: confidentialInboxUrl,
      logger,
    }),
    // People by e-mail through the Keycloak Admin API client the worker uses for groups.
    people: peopleService({
      pool,
      directory: peopleDirectory,
      hourlyLimit: env.PEOPLE_LOOKUP_HOURLY_LIMIT,
      institutionAttribute: env.AUTENTICA_INSTITUTION_ATTRIBUTE,
      logger,
    }),
  },
});

let shuttingDown = false;

let boss: PgBoss | undefined;
queue.started().then(
  (started) => {
    boss = started;
  },
  () => undefined,
);
if (env.METRICS_TOKEN === undefined && env.NODE_ENV === 'production') {
  logger.warn('METRICS_TOKEN is not set: /metrics answers 404 and this instance is not monitored');
}
const prometheus = createMetrics({
  logger,
  deliveries: metrics,
  pool,
  boss: () => boss,
  limits: limitDefaultsFromEnv(env),
  inboxStreams: { stats: () => streams.stats(), listenerConnected: () => listener.isConnected() },
});

const app = createApp({
  nodeEnv: env.NODE_ENV,
  logger,
  readiness: [databaseCheck(pool), queueCheck(queue)],
  isShuttingDown: () => shuttingDown,
  authenticators,
  features,
  auth: {
    ...(auth === undefined ? {} : { service: auth }),
    ...(login === undefined ? {} : { login }),
  },
  apiDocs: apiDocsEnabled(env),
  metrics: { metrics: prometheus, token: env.METRICS_TOKEN },
});

// Expired sessions are refused on every lookup; this only keeps the table small.
const sessionPurge = setInterval(() => {
  if (login === undefined) return;
  sessions.purgeExpired().then(
    (count) => {
      if (count > 0) logger.info('expired sessions deleted', { count });
    },
    (error: unknown) => {
      logger.warn('session purge failed', { error });
    },
  );
}, SESSION_PURGE_INTERVAL_MS);
sessionPurge.unref();

const server = app.listen(env.PORT, (error?: Error) => {
  if (error !== undefined) {
    logger.error('cannot listen', { port: env.PORT, error });
    void exit(logger, 1);
    return;
  }
  logger.info('listening', { port: env.PORT, nodeEnv: env.NODE_ENV });
});
queue.start();
listener.start();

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
    clearInterval(sessionPurge);
    // Open streams would hold server.close() until the deadline.
    streams.closeAll();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    await listener.stop();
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
