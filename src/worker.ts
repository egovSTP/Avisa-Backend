/**
 * Worker process entry point: the delivery workers (T1.4).
 *
 * Takes delivery jobs from pg-boss, one queue per channel, and runs each through its
 * channel handler and the delivery state machine (src/modules/deliveries). This process
 * also supervises pg-boss (supervise: true): it gives up on jobs whose worker died
 * (expiry) and retries or dead-letters them. Run at least one worker process.
 *
 * It also sends the status webhooks (T1.6, ADR 0005): every applied status change
 * records its webhook in the same transaction, and the webhook worker calls the systems,
 * a notification's events in order. Without WEBHOOK_SECRETS_KEY no webhook is sent:
 * they wait in their queue.
 *
 * Handlers: SMS through Unitel when UNITEL_BASE_URL is set (src/config/unitel.ts), e-mail
 * over SMTP when SMTP_HOST is set (src/config/smtp.ts); fakes for in-app until T3.3, and
 * for SMS or e-mail when their provider is not configured. The fakes send nothing and
 * report success, so they are refused in production: there, a channel without a real
 * handler is not worked, and its jobs wait in the queue.
 *
 * E-mail is sent at most EMAIL_RATE_LIMIT_PER_HOUR × EMAIL_RATE_SAFETY_MARGIN per hour,
 * summed over every worker instance (T3.2, ADR 0008): the deliver-email queue has no
 * pg-boss work() worker but its own fetch loops (src/queue/email-worker.ts), which take a
 * job only when the rate gate (src/channels/email/rate-gate.ts) grants a send slot. Every
 * 5 minutes a check warns (alert email-backlog) if the e-mails waiting have stayed above
 * the hourly budget for a full hour.
 *
 * Bounces (T3.3): when BOUNCE_IMAP_HOST is set, the bounce job reads the bounces mailbox
 * every BOUNCE_POLL_INTERVAL_SECONDS (one worker at a time: an advisory lock) and fails
 * the e-mails that bounced; hard bounces suppress the address. Without it e-mail stays
 * sent, as SMTP gives no proof either way.
 *
 * Institutions (T4.1): when INSTITUTION_API_KEY, PDI_CONSUMER_KEY and PDI_CONSUMER_SECRET
 * are set, a pg-boss schedule (INSTITUTION_SYNC_CRON, UTC) refreshes the institutions
 * cache from the Institutions API.
 *
 * Group recipients (T6.2): when AUTENTICA_ADMIN_CLIENT_ID and _SECRET are set, the inapp
 * handler resolves a group's members through Autentica's Keycloak Admin API (read only,
 * cached GROUP_CACHE_SECONDS) and writes their inbox items in chunks of
 * GROUP_FANOUT_CHUNK_SIZE, each committed on a connection of its own. Without them a
 * group delivery fails with GROUPS_NOT_CONFIGURED (the API refuses new ones).
 *
 * Retention (T4.3): a pg-boss schedule (RETENTION_PURGE_CRON, UTC) purges the content of
 * notifications past their retention and masks their recipients, keeping a keyed hash
 * (RECIPIENT_HASH_KEY; without it nothing is purged and an alert is logged).
 *
 * Health: /health/live and /health/ready on WORKER_HEALTH_PORT (database, queue, and the
 * SMTP login when e-mail is real). The SMTP login is also checked once at start; a failure
 * is logged as an alert and makes the worker not ready, but does not stop SMS. With e-mail
 * worked, /health/email-rate reports the hourly rate.
 *
 * On SIGTERM (or SIGINT): every queue stops taking jobs at once (pg-boss's work() workers
 * through offWork, the e-mail loops through their stop()); the e-mail loops' running jobs
 * are waited for, at most 15 s, then pg-boss waits for its own (at most 10 s), then the
 * database pool closes and the process exits 0. The e-mail loops are waited for before
 * pg-boss stops: settling their jobs needs pg-boss and the pool.
 */
import { startEmailBacklogCheck, type EmailBacklogCheck } from './channels/email/backlog-check.js';
import { imapBounceMailbox } from './channels/email/bounce-mailbox.js';
import { smtpCheck } from './channels/email/health.js';
import { emailRateBudget } from './channels/email/rate-budget.js';
import { emailRateGate, type EmailRateGate } from './channels/email/rate-gate.js';
import { smtpEmailHandler } from './channels/email/smtp-handler.js';
import { smtpTransports, type SmtpTransports } from './channels/email/transports.js';
import { fakeChannelHandlers } from './channels/fake.js';
import type { ChannelHandlers } from './channels/handler.js';
import { inboxHandler } from './channels/inapp/inbox-handler.js';
import { createUnitelClient, type UnitelClient } from './channels/sms/unitel-client.js';
import { unitelSmsHandler } from './channels/sms/unitel-handler.js';
import { parseBounceConfig, type BounceConfig } from './config/bounces.js';
import { EnvValidationError, loadEnvOrExit, type Env } from './config/env.js';
import { parseSmtpConfig, type SmtpConfig } from './config/smtp.js';
import { parseUnitelConfig, type UnitelConfig } from './config/unitel.js';
import { createPool, databaseCheck } from './db/pool.js';
import { createLogger, type Logger } from './logging/logger.js';
import { bounceJob, type BounceJob } from './modules/bounces/job.js';
import { bounceProcessor } from './modules/bounces/processor.js';
import { deliveryConfirmation } from './modules/deliveries/confirmation.js';
import { deliveryEventBus } from './modules/deliveries/events.js';
import { deliveryMetrics } from './modules/deliveries/metrics.js';
import { deliveryProcessor } from './modules/deliveries/processor.js';
import { pgDeliveryRepository } from './modules/deliveries/repository.js';
import { deliveryStateMachine } from './modules/deliveries/state-machine.js';
import type { ReadinessCheck } from './modules/health/service.js';
import {
  keycloakAdminClient,
  keycloakAdminConfigFromEnv,
} from './modules/groups/keycloak-admin.js';
import { groupResolver } from './modules/groups/resolver.js';
import { inboxEventBus } from './modules/inbox/events.js';
import { pgInboxRepository } from './modules/inbox/repository.js';
import { workerHealthServer } from './modules/health/worker-server.js';
import { webhookProcessor } from './modules/webhooks/processor.js';
import { webhookRecorder } from './modules/webhooks/recorder.js';
import { retentionPurge } from './modules/retention/purge.js';
import { contentKeyringFromEnv } from './modules/confidential/content-cipher.js';
import { parseRecipientHashKey } from './modules/retention/recipient-hash.js';
import { pgWebhookRepository } from './modules/webhooks/repository.js';
import { parseMasterKey } from './modules/webhooks/secrets.js';
import { httpWebhookSender } from './modules/webhooks/sender.js';
import { createQueueRuntime, queueCheck } from './queue/boss.js';
import { startInstitutionSync } from './queue/institution-sync-worker.js';
import {
  institutionApiClient,
  institutionApiConfigFromEnv,
} from './modules/institutions/client.js';
import { institutionSync } from './modules/institutions/sync.js';
import type { DeliveryChannel } from './queue/delivery-queue.js';
import { startDeliveryWorkers, type DeliveryWorkerConfig } from './queue/delivery-workers.js';
import { startEmailWorker, type EmailWorker } from './queue/email-worker.js';
import { startRetentionPurge } from './queue/retention-purge-worker.js';
import { pgBossWebhookQueue } from './queue/webhook-queue.js';
import { startWebhookWorkers } from './queue/webhook-workers.js';
import { stopFetching } from './queue/worker-shutdown.js';
import { createMetrics, type ProviderProbe } from './modules/metrics/registry.js';
import { smtpProbe, unitelProbe } from './modules/metrics/probes.js';
import { limitDefaultsFromEnv } from './modules/usage/limits.js';
import type { PgBoss } from 'pg-boss';

/**
 * The shutdown's budget, below the usual 30 s grace: up to 15 s for the e-mail loops
 * (EMAIL_STOP_TIMEOUT_MS), then up to 10 s for pg-boss's own workers (boss.ts).
 */
const SHUTDOWN_TIMEOUT_MS = 25_000;
/** How often the worker records the unconfirmed deliveries now due (T2.3). */
const CONFIRMATION_SWEEP_INTERVAL_MS = 5 * 60_000;

const env = loadEnvOrExit();
const logger = createLogger({ level: env.LOG_LEVEL, service: 'avisa-worker' });

function workerConfig(e: Env, channels: readonly DeliveryChannel[]): DeliveryWorkerConfig {
  const settings = {
    sms: { concurrency: e.DELIVERY_SMS_CONCURRENCY, maxAttempts: e.DELIVERY_SMS_MAX_ATTEMPTS },
    email: {
      concurrency: e.DELIVERY_EMAIL_CONCURRENCY,
      maxAttempts: e.DELIVERY_EMAIL_MAX_ATTEMPTS,
    },
    inapp: {
      concurrency: e.DELIVERY_INAPP_CONCURRENCY,
      maxAttempts: e.DELIVERY_INAPP_MAX_ATTEMPTS,
      pollingIntervalSeconds: e.DELIVERY_INAPP_POLLING_INTERVAL_MS / 1000,
    },
  };
  return {
    channels: Object.fromEntries(channels.map((channel) => [channel, settings[channel]])),
    retryDelaySeconds: e.DELIVERY_RETRY_DELAY_SECONDS,
    retryDelayMaxSeconds: e.DELIVERY_RETRY_DELAY_MAX_SECONDS,
    jobExpireSeconds: e.DELIVERY_JOB_EXPIRE_SECONDS,
    // E-mail jobs are taken only through the hourly rate gate, by the e-mail fetch loops.
    fetchLoopChannels: ['email'],
  };
}

/** Readiness may wait for an SMTP login over the internet: longer than the API's 2 s. */
const WORKER_CHECK_TIMEOUT_MS = 8_000;

function loadOrExit<T>(load: () => T): T {
  try {
    return load();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}

const production = env.NODE_ENV === 'production';
const handlers: ChannelHandlers = production ? {} : fakeChannelHandlers();
const inboxEvents = inboxEventBus(logger);
const keycloakAdmin = keycloakAdminConfigFromEnv(env);
if (keycloakAdmin === null) {
  logger.warn('AUTENTICA_ADMIN_CLIENT_ID is not set: group notifications cannot be delivered');
} else {
  logger.info('group recipients through the Keycloak Admin API', {
    host: new URL(keycloakAdmin.baseUrl).host,
    realm: keycloakAdmin.realm,
    client: keycloakAdmin.clientId,
  });
}
const groupMembers =
  keycloakAdmin === null
    ? undefined
    : groupResolver({
        api: keycloakAdminClient(keycloakAdmin),
        institutionAttribute: env.AUTENTICA_INSTITUTION_ATTRIBUTE,
        cacheTtlMs: env.GROUP_CACHE_SECONDS * 1_000,
      });
// The inbox is Avisa's own table, not a remote provider: real everywhere (T6.1).
// inbox.created is published in this process; real time (T6.4) will listen to it.
// Confidential messages (T9.2): opened to deliver them, sealed again in the inbox.
const contentKeyring = contentKeyringFromEnv(env);
if (contentKeyring === null) {
  logger.warn('CONTENT_ENCRYPTION_KEY is not set: confidential messages cannot be delivered');
} else {
  logger.info('confidential content key', {
    keyId: contentKeyring.current.id,
    previousKeyIds: contentKeyring.previous.map((key) => key.id),
  });
}
const inboxDeps = {
  repository: pgInboxRepository(),
  events: inboxEvents,
  linkDomains: env.INAPP_LINK_DOMAINS,
  contentKeyring,
};
handlers.inapp = inboxHandler(inboxDeps);
let unitelClient: UnitelClient | undefined;
const unitel: UnitelConfig | null = loadOrExit(() => parseUnitelConfig(process.env));
if (unitel !== null) {
  unitelClient = createUnitelClient(unitel);
  handlers.sms = unitelSmsHandler({ config: unitel, client: unitelClient, logger });
  logger.info('SMS through Unitel', {
    host: new URL(unitel.baseUrl).host,
    senders: [...unitel.accounts.keys()],
  });
  if (production && new URL(unitel.baseUrl).protocol !== 'https:') {
    logger.warn('Unitel is called over plain HTTP: credentials cross the network unencrypted', {
      host: new URL(unitel.baseUrl).host,
    });
  }
} else if (production) {
  logger.error('UNITEL_BASE_URL is not set: SMS jobs wait in their queue');
}
const smtp: SmtpConfig | null = loadOrExit(() => parseSmtpConfig(process.env, env.NODE_ENV));
let transports: SmtpTransports | undefined;
const readiness: ReadinessCheck[] = [];
let smtpReadiness: ReturnType<typeof smtpCheck> | undefined;
if (smtp !== null) {
  transports = smtpTransports(smtp);
  handlers.email = smtpEmailHandler({ config: smtp, transports, logger });
  smtpReadiness = smtpCheck(transports);
  logger.info('e-mail over SMTP', {
    host: smtp.host,
    port: smtp.port,
    defaultFrom: smtp.defaultFrom,
  });
  if (smtp.tlsAllowUntrusted) {
    logger.warn('SMTP certificates are not checked (SMTP_TLS_ALLOW_UNTRUSTED): local use only');
  }
} else if (production) {
  logger.error('SMTP_HOST is not set: e-mail jobs wait in their queue');
}
const fakes = (Object.keys(handlers) as DeliveryChannel[]).filter(
  (channel) =>
    channel !== 'inapp' &&
    (channel !== 'sms' || unitel === null) &&
    (channel !== 'email' || smtp === null),
);
if (production) {
  logger.warn(
    'only real channel handlers in production: other channels are not worked; their jobs wait',
    {
      worked: Object.keys(handlers),
    },
  );
} else if (fakes.length > 0) {
  logger.warn('fake channel handlers: nothing is really sent on these channels', {
    channels: fakes,
    nodeEnv: env.NODE_ENV,
  });
}
const channels = Object.keys(handlers) as DeliveryChannel[];
const emailWorked = channels.includes('email');
// Validated with the environment: the configuration leaves room for one e-mail at least.
const emailBudget = emailRateBudget({
  limitPerHour: env.EMAIL_RATE_LIMIT_PER_HOUR,
  safetyMargin: env.EMAIL_RATE_SAFETY_MARGIN,
  priorityReserve: env.EMAIL_RATE_PRIORITY_RESERVE,
});
if (emailWorked) {
  logger.info('hourly e-mail rate', {
    limitPerHour: env.EMAIL_RATE_LIMIT_PER_HOUR,
    effective: emailBudget.effective,
    normalCap: emailBudget.normalCap,
    cooldownMinutes: env.EMAIL_RATE_COOLDOWN_MINUTES,
  });
}
const bounces: BounceConfig | null = loadOrExit(() => parseBounceConfig(process.env, env.NODE_ENV));
if (bounces === null && smtp !== null) {
  logger.warn('BOUNCE_IMAP_HOST is not set: bounces are not read and e-mails stay sent');
}

// Every job holds one connection for its run (the delivery's row lock), plus a few spare.
// Each e-mail loop also takes one for its reservations (and for a throttled job's
// reschedule) while other loops' jobs run: the e-mail concurrency is counted twice.
const config = workerConfig(env, channels);
const webhooksEnabled = env.WEBHOOK_SECRETS_KEY !== undefined;
const connections =
  Object.values(config.channels).reduce((sum, c) => sum + c.concurrency, 0) +
  (emailWorked ? env.DELIVERY_EMAIL_CONCURRENCY : 0) +
  (webhooksEnabled ? env.WEBHOOK_CONCURRENCY : 0) +
  // The bounce job: its advisory lock, and the transaction of the bounce it handles.
  (bounces === null ? 0 : 2) +
  // The institutions sync (T4.1) and the retention purge (T4.3): one transaction each.
  2 +
  // The /metrics reads (T4.4): one short query at a time, cached.
  1 +
  // A group's fan-out (T6.2) commits its chunks on a second connection while the
  // delivery's own is held: the in-app concurrency is counted twice.
  (groupMembers === undefined ? 0 : env.DELIVERY_INAPP_CONCURRENCY) +
  2;
const pool = createPool({
  databaseUrl: env.DATABASE_URL,
  applicationName: 'avisa-worker',
  logger,
  max: connections,
});
if (groupMembers !== undefined) {
  // Now that the pool exists: a group's fan-out commits its chunks on it (T6.2).
  handlers.inapp = inboxHandler({
    ...inboxDeps,
    groups: { resolver: groupMembers, pool, chunkSize: env.GROUP_FANOUT_CHUNK_SIZE, logger },
  });
}
const queue = createQueueRuntime({
  databaseUrl: env.DATABASE_URL,
  applicationName: 'avisa-worker-queue',
  logger,
  // schedule: the crons of the institutions sync (T4.1) and the retention purge (T4.3).
  boss: { supervise: true, schedule: true },
});

const events = deliveryEventBus(logger);
const metrics = deliveryMetrics();
const maxAttempts = {
  sms: env.DELIVERY_SMS_MAX_ATTEMPTS,
  email: env.DELIVERY_EMAIL_MAX_ATTEMPTS,
  inapp: env.DELIVERY_INAPP_MAX_ATTEMPTS,
};
const webhookRepository = pgWebhookRepository();
const webhookQueue = pgBossWebhookQueue(queue);
const stateMachine = deliveryStateMachine({
  pool,
  events,
  metrics,
  logger,
  // Recorded even while webhooks are disabled: they wait for WEBHOOK_SECRETS_KEY.
  inTransaction: [webhookRecorder(webhookRepository, webhookQueue)],
});
const processor = deliveryProcessor({
  pool,
  repository: pgDeliveryRepository(),
  stateMachine,
  handlers,
  metrics,
  logger,
  maxAttempts,
  // Only SMS waits for proof: SMTP gives none, in-app is delivered once stored.
  confirmationWindowMs: { sms: env.DELIVERY_CONFIRMATION_WINDOW_HOURS * 3_600_000 },
  contentKeyring,
});
const confirmation = deliveryConfirmation({ pool, stateMachine, logger });

/** Unconfirmed deliveries: safe with several workers (SKIP LOCKED); a failure waits for the next. */
function sweepUnconfirmed(): void {
  confirmation.sweepUnconfirmed().catch((error: unknown) => {
    logger.error('confirmation sweep failed', { error });
  });
}
const confirmationSweep = setInterval(sweepUnconfirmed, CONFIRMATION_SWEEP_INTERVAL_MS);
confirmationSweep.unref();

let bounceReader: BounceJob | undefined;
if (bounces !== null) {
  bounceReader = bounceJob({
    pool,
    mailbox: imapBounceMailbox(bounces),
    processor: bounceProcessor({
      pool,
      stateMachine,
      logger,
      messageIdDomain: smtp?.messageIdDomain ?? 'avisa.gov.st',
      suppressAfter: bounces.suppressAfter,
      windowDays: bounces.windowDays,
    }),
    logger,
    intervalMs: bounces.pollIntervalSeconds * 1_000,
  });
  bounceReader.start();
  logger.info('bounce job on', {
    host: bounces.host,
    mailbox: bounces.mailbox,
    everySeconds: bounces.pollIntervalSeconds,
  });
  if (bounces.tlsAllowUntrusted) {
    logger.warn(
      'IMAP certificates are not checked (BOUNCE_IMAP_TLS_ALLOW_UNTRUSTED): local use only',
    );
  }
}

readiness.push(databaseCheck(pool), queueCheck(queue));
if (smtpReadiness !== undefined) {
  readiness.push(smtpReadiness);
  // Checked once at start: a wrong password or a server without STARTTLS shows at once.
  smtpReadiness.verifyNow().then(
    () => {
      logger.info('SMTP login verified', { host: smtp?.host });
    },
    (error: unknown) => {
      logger.error('SMTP login failed: e-mail is retried until it works; worker not ready', {
        alert: 'smtp-config',
        host: smtp?.host,
        error,
      });
    },
  );
}
/** Set once pg-boss has started and the e-mail loops run. */
let emailGate: EmailRateGate | undefined;
let emailWorker: EmailWorker | undefined;
let emailBacklog: EmailBacklogCheck | undefined;

// /metrics (T4.4): the counters, the queues and, for this worker, its providers.
let startedBoss: PgBoss | undefined;
queue.started().then(
  (started) => {
    startedBoss = started;
  },
  () => undefined,
);
const providerProbes: ProviderProbe[] = [];
if (unitel !== null) providerProbes.push(unitelProbe(unitel.baseUrl));
if (smtpReadiness !== undefined) providerProbes.push(smtpProbe(smtpReadiness));
if (env.METRICS_TOKEN === undefined && production) {
  logger.warn('METRICS_TOKEN is not set: /metrics answers 404 and this worker is not monitored');
}
const prometheus = createMetrics({
  logger,
  deliveries: metrics,
  pool,
  boss: () => startedBoss,
  limits: limitDefaultsFromEnv(env),
  providers: providerProbes,
  ...(emailWorked
    ? {
        emailRate: () =>
          emailGate === undefined
            ? Promise.reject(new Error('the e-mail rate gate has not started yet'))
            : emailGate.status(),
      }
    : {}),
});

const health = workerHealthServer({
  metrics: { metrics: prometheus, token: env.METRICS_TOKEN },
  logger,
  readiness,
  isShuttingDown: () => shuttingDown,
  timeoutMs: WORKER_CHECK_TIMEOUT_MS,
  ...(emailWorked
    ? {
        emailRate: () =>
          emailGate === undefined
            ? Promise.reject(new Error('the e-mail rate gate has not started yet'))
            : emailGate.status(),
      }
    : {}),
});
health.on('error', (error) => {
  logger.error('cannot serve the worker health endpoints', { port: env.WORKER_HEALTH_PORT, error });
  void shutdown('health server failed', 1);
});
health.listen(env.WORKER_HEALTH_PORT, () => {
  logger.info('worker health endpoints listening', { port: env.WORKER_HEALTH_PORT });
});

const webhooks =
  env.WEBHOOK_SECRETS_KEY === undefined
    ? undefined
    : webhookProcessor({
        pool,
        repository: webhookRepository,
        queue: webhookQueue,
        sender: httpWebhookSender,
        masterKey: parseMasterKey(env.WEBHOOK_SECRETS_KEY),
        policy: {
          requireHttps: env.NODE_ENV === 'production',
          allowedHosts: env.WEBHOOK_ALLOWED_HOSTS ?? [],
        },
        logger,
        maxAttempts: env.WEBHOOK_MAX_ATTEMPTS,
        maxAgeHours: env.WEBHOOK_MAX_AGE_HOURS,
        timeoutSeconds: env.WEBHOOK_TIMEOUT_SECONDS,
      });
if (webhooks === undefined) {
  logger.warn('WEBHOOK_SECRETS_KEY is not set: status webhooks wait in their queue');
}

// The institutions cache (T4.1): refreshed on a schedule, when the API is configured.
const institutionApi = institutionApiConfigFromEnv(env);
const institutions =
  institutionApi === null
    ? null
    : institutionSync({ pool, source: institutionApiClient(institutionApi), logger });

// The retention purge (T4.3): needs the key of the recipient hashes.
const purge =
  env.RECIPIENT_HASH_KEY === undefined
    ? null
    : retentionPurge({
        pool,
        key: parseRecipientHashKey(env.RECIPIENT_HASH_KEY),
        logger,
        batchSize: env.RETENTION_PURGE_BATCH_SIZE,
      });

queue.start();
queue
  .started()
  .then(async (boss) => {
    const started = await startDeliveryWorkers(boss, processor, config, logger);
    if (webhooks !== undefined) {
      await startWebhookWorkers(
        boss,
        webhooks,
        {
          concurrency: env.WEBHOOK_CONCURRENCY,
          maxAttempts: env.WEBHOOK_MAX_ATTEMPTS,
          retryDelaySeconds: env.WEBHOOK_RETRY_DELAY_SECONDS,
          retryDelayMaxSeconds: env.WEBHOOK_RETRY_DELAY_MAX_SECONDS,
          timeoutSeconds: env.WEBHOOK_TIMEOUT_SECONDS,
        },
        logger,
      );
    }
    if (emailWorked && !shuttingDown) {
      const gate = emailRateGate({ pool, boss, budget: emailBudget, logger });
      emailGate = gate;
      emailWorker = startEmailWorker({
        boss,
        pool,
        gate,
        processor,
        config: {
          concurrency: env.DELIVERY_EMAIL_CONCURRENCY,
          jobExpireSeconds: env.DELIVERY_JOB_EXPIRE_SECONDS,
          cooldownMinutes: env.EMAIL_RATE_COOLDOWN_MINUTES,
        },
        logger,
      });
      emailBacklog = startEmailBacklogCheck({ status: () => gate.status(), logger });
    }
    await startInstitutionSync(boss, institutions, env.INSTITUTION_SYNC_CRON, logger);
    await startRetentionPurge(boss, purge, env.RETENTION_PURGE_CRON, logger);
    return started;
  })
  .then((started) => {
    if (shuttingDown) return;
    // Logged once every worker, the e-mail loops included, has been started.
    logger.info('workers ready', { channels: started, webhooks: webhooks !== undefined });
  })
  .catch((error: unknown) => {
    logger.error('could not start the delivery workers', { error });
    void shutdown('start-up failed', 1);
  });

function exit(log: Logger, code: number): Promise<void> {
  return new Promise((resolve) => {
    log.on('finish', () => {
      process.exit(code);
    });
    log.end();
    resolve();
  });
}

let shuttingDown = false;
async function shutdown(reason: string, code = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutting down', { reason });
  const deadline = setTimeout(() => {
    logger.error('shutdown took too long', { timeoutMs: SHUTDOWN_TIMEOUT_MS });
    void exit(logger, 1);
  }, SHUTDOWN_TIMEOUT_MS + 2_000);
  deadline.unref();
  clearInterval(confirmationSweep);
  try {
    emailBacklog?.stop();
    // Every queue stops fetching now, not only once the e-mail runs are over. The e-mail
    // loops are waited for before pg-boss and the pool close: they settle their jobs with both.
    // The bounce job stops meanwhile; it also needs the pool.
    const boss = queue.isStarted ? await queue.started() : undefined;
    await Promise.all([stopFetching({ boss, emailWorker, logger }), bounceReader?.stop()]);
    await queue.stop();
    health.close();
    unitelClient?.close();
    transports?.close();
    await pool.end();
    clearTimeout(deadline);
    logger.info('stopped');
    await exit(logger, code);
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
  void shutdown('unhandled promise rejection', 1);
});
process.on('uncaughtException', (error) => {
  logger.error('uncaught exception', { error });
  void shutdown('uncaught exception', 1);
});
