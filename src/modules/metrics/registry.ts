/**
 * Prometheus metrics (T4.4, ADR 0009): GET /metrics on the API's port and on the worker's
 * health port, behind METRICS_TOKEN (auth.ts). Never on the PDI or the load balancer.
 *
 * Every process exposes:
 *   avisa_deliveries_total{channel,event}      what this process did since it started
 *                                              (T1.4): queued by the API; sent, delivered,
 *                                              failed and retries by the workers. Sum over
 *                                              instances.
 *   avisa_process_*, avisa_nodejs_*            Node.js process metrics (prom-client).
 *   avisa_metrics_source_up{source}            0 when a source below could not be read.
 *
 * Sources read from the database, the same on every instance (alert on max without
 * instance), cached for CACHE_MS so several scrapes cost one read:
 *   avisa_queue_jobs{queue,state}              pg-boss jobs per queue: ready, deferred,
 *                                              active, failed
 *   avisa_webhook_dispatches_pending           webhook calls not yet answered for good
 *   avisa_webhook_oldest_pending_seconds       age of the oldest of them
 *   avisa_daily_limit_usage_ratio{system,channel}
 *                                              today's (UTC) usage over the daily limit,
 *                                              per active system (T4.2)
 * API only (T6.4):
 *   avisa_inbox_streams_open                   GET /me/notifications/stream responses open
 *                                              on this instance now
 *   avisa_inbox_stream_events_total{event}     events written to those streams since the
 *                                              process started: notification, unread-count
 *   avisa_inbox_listener_up                    1 while this instance's LISTEN connection on
 *                                              avisa_inbox is up
 * Worker only:
 *   avisa_email_rate_*                         the hourly e-mail budget (T3.2): used,
 *                                              effective, normal_cap, waiting (e-mails ready
 *                                              and waiting for a slot), seconds_to_next_slot,
 *                                              cooling_down
 *   avisa_provider_up{provider}                1 when the provider answers: SMTP login,
 *                                              TCP/TLS connection to Unitel (probes.ts)
 *
 * Nothing here carries an id of a notification, a recipient or content.
 */
import { Counter, Gauge, Registry, collectDefaultMetrics } from 'prom-client';
import type pg from 'pg';
import type { PgBoss } from 'pg-boss';
import type { EmailRateStatus } from '../../channels/email/rate-gate.js';
import type { Logger } from '../../logging/logger.js';
import { DELIVERY_QUEUES } from '../../queue/delivery-queue.js';
import { DEAD_LETTER_QUEUE } from '../../queue/delivery-workers.js';
import { WEBHOOK_DEAD_LETTER_QUEUE, WEBHOOK_QUEUE } from '../../queue/webhook-queue.js';
import type { LimitDefaults } from '../usage/limits.js';
import { STREAM_EVENTS, type InboxStreamStats } from '../inbox/stream.js';
import { DELIVERY_COUNTERS, type DeliveryMetrics } from '../deliveries/metrics.js';

export const CACHE_MS = 15_000;
export const METRICS_CONTENT_TYPE = Registry.PROMETHEUS_CONTENT_TYPE;

export const QUEUES = [
  ...Object.values(DELIVERY_QUEUES),
  DEAD_LETTER_QUEUE,
  WEBHOOK_QUEUE,
  WEBHOOK_DEAD_LETTER_QUEUE,
] as const;

/** A provider probe: resolves when the provider answers. */
export interface ProviderProbe {
  provider: 'unitel' | 'smtp';
  check(): Promise<void>;
}

export interface MetricsDeps {
  logger: Logger;
  deliveries: DeliveryMetrics;
  pool: pg.Pool;
  /** pg-boss once started; until then the queue gauges are not read. */
  boss: () => PgBoss | undefined;
  limits: LimitDefaults;
  /** API only: the inbox streams and their LISTEN connection (T6.4). */
  inboxStreams?: { stats: () => InboxStreamStats; listenerConnected: () => boolean };
  /** Worker only, when it works e-mail. */
  emailRate?: () => Promise<EmailRateStatus>;
  /** Worker only. */
  providers?: readonly ProviderProbe[];
  /** For tests. */
  now?: () => number;
}

export interface Metrics {
  render(): Promise<string>;
  readonly contentType: string;
}

/** Runs read() at most once per CACHE_MS; a failure is not cached. */
function cached<T>(read: () => Promise<T>, now: () => number): () => Promise<T> {
  let last: { at: number; value: T } | undefined;
  let running: Promise<T> | undefined;
  return () => {
    if (last !== undefined && now() - last.at < CACHE_MS) return Promise.resolve(last.value);
    running ??= read()
      .then((value) => {
        last = { at: now(), value };
        return value;
      })
      .finally(() => {
        running = undefined;
      });
    return running;
  };
}

interface UsageRow {
  system: string;
  sms_used: number;
  sms_limit: number;
  emails_used: number;
  email_limit: number;
}

export function createMetrics(deps: MetricsDeps): Metrics {
  const now = deps.now ?? Date.now;
  const registry = new Registry();
  collectDefaultMetrics({ register: registry, prefix: 'avisa_' });
  const gauge = (name: string, help: string, labelNames: string[] = []) =>
    new Gauge({ name, help, labelNames, registers: [registry] });

  // The counters are read from memory on every scrape.
  const deliveries = deps.deliveries;
  new Counter({
    name: 'avisa_deliveries_total',
    help: 'Delivery status changes made by this process since it started, per channel (T1.4).',
    labelNames: ['channel', 'event'],
    registers: [registry],
    collect() {
      this.reset();
      for (const [channel, counts] of Object.entries(deliveries.snapshot())) {
        for (const event of DELIVERY_COUNTERS) this.inc({ channel, event }, counts[event]);
      }
    },
  });

  const inboxStreams = deps.inboxStreams;
  if (inboxStreams !== undefined) {
    new Gauge({
      name: 'avisa_inbox_streams_open',
      help: 'Inbox event streams (GET /me/notifications/stream) open on this instance (T6.4).',
      registers: [registry],
      collect() {
        this.set(inboxStreams.stats().open);
      },
    });
    new Counter({
      name: 'avisa_inbox_stream_events_total',
      help: 'Events written to the inbox streams of this instance since it started (T6.4).',
      labelNames: ['event'],
      registers: [registry],
      collect() {
        this.reset();
        const { pushed } = inboxStreams.stats();
        for (const event of STREAM_EVENTS) this.inc({ event }, pushed[event]);
      },
    });
    new Gauge({
      name: 'avisa_inbox_listener_up',
      help: "1 while this instance's LISTEN connection on avisa_inbox is up (T6.4).",
      registers: [registry],
      collect() {
        this.set(inboxStreams.listenerConnected() ? 1 : 0);
      },
    });
  }

  // Every other source is read before the registry is serialised (render(), below): the
  // registry collects its metrics concurrently, in no set order. A source that cannot be
  // read leaves its gauges empty, never at a stale or zero value, and says so here.
  const sourceUp = gauge(
    'avisa_metrics_source_up',
    '1 when the source could be read for this scrape, 0 when it failed.',
    ['source'],
  );
  const sources: { name: string; gauges: Gauge[]; read: () => Promise<void> }[] = [];

  // Counted from pgboss.job itself, not pg-boss's cached counts, which only its monitor
  // refreshes. Completed and cancelled jobs are not read.
  const queueJobs = gauge(
    'avisa_queue_jobs',
    'pg-boss jobs per queue and state: ready, deferred (a retry waiting for its back-off), active, failed (kept by pg-boss for a few days).',
    ['queue', 'state'],
  );
  const readQueues = cached(async () => {
    if (deps.boss() === undefined) throw new Error('pg-boss has not started');
    const { rows } = await deps.pool.query<{
      queue: string;
      ready: number;
      deferred: number;
      active: number;
      failed: number;
    }>(
      `SELECT q.name AS queue,
              count(j.*) FILTER (WHERE j.state IN ('created', 'retry') AND j.start_after <= now())::int AS ready,
              count(j.*) FILTER (WHERE j.state IN ('created', 'retry') AND j.start_after > now())::int AS deferred,
              count(j.*) FILTER (WHERE j.state = 'active')::int AS active,
              count(j.*) FILTER (WHERE j.state = 'failed')::int AS failed
         FROM unnest($1::text[]) AS q(name)
         LEFT JOIN pgboss.job j
           ON j.name = q.name AND j.state IN ('created', 'retry', 'active', 'failed')
        GROUP BY q.name`,
      [[...QUEUES]],
    );
    return rows;
  }, now);
  sources.push({
    name: 'queues',
    gauges: [queueJobs],
    read: async () => {
      for (const q of await readQueues()) {
        queueJobs.set({ queue: q.queue, state: 'ready' }, q.ready);
        queueJobs.set({ queue: q.queue, state: 'deferred' }, q.deferred);
        queueJobs.set({ queue: q.queue, state: 'active' }, q.active);
        queueJobs.set({ queue: q.queue, state: 'failed' }, q.failed);
      }
    },
  });

  const webhookPending = gauge(
    'avisa_webhook_dispatches_pending',
    'Status webhooks recorded and not yet answered for good (the webhook backlog).',
  );
  const webhookOldest = gauge(
    'avisa_webhook_oldest_pending_seconds',
    'Age of the oldest pending status webhook; 0 when none is pending.',
  );
  const readWebhooks = cached(async () => {
    const { rows } = await deps.pool.query<{ pending: number; oldest: number | null }>(
      `SELECT count(*)::int AS pending,
              extract(epoch FROM now() - min(created_at))::float8 AS oldest
         FROM webhook_dispatches WHERE status = 'pending'`,
    );
    return rows[0] ?? { pending: 0, oldest: null };
  }, now);
  sources.push({
    name: 'webhooks',
    gauges: [webhookPending, webhookOldest],
    read: async () => {
      const row = await readWebhooks();
      webhookPending.set(row.pending);
      webhookOldest.set(row.oldest ?? 0);
    },
  });

  const usageRatio = gauge(
    'avisa_daily_limit_usage_ratio',
    "Today's (UTC) usage over the system's daily limit, sent plus still queued (T4.2).",
    ['system', 'channel'],
  );
  const readUsage = cached(async () => {
    const { rows } = await deps.pool.query<UsageRow>(
      `SELECT y.name AS system,
              (COALESCE((SELECT sum(parts) FROM sms_usage_daily
                          WHERE system_id = y.id AND day = d.today), 0)
               + COALESCE(p.sms_parts, 0))::int AS sms_used,
              COALESCE(y.sms_daily_limit, $1)::int AS sms_limit,
              (COALESCE((SELECT sum(emails) FROM usage_daily
                          WHERE system_id = y.id AND day = d.today), 0)
               + COALESCE(p.emails, 0))::int AS emails_used,
              COALESCE(y.email_daily_limit, $2)::int AS email_limit
         FROM systems y
        CROSS JOIN (SELECT (clock_timestamp() AT TIME ZONE 'UTC')::date AS today) d
         LEFT JOIN usage_pending p ON p.system_id = y.id
        WHERE y.status = 'active'`,
      [deps.limits.smsPartsPerDay, deps.limits.emailsPerDay],
    );
    return rows;
  }, now);
  sources.push({
    name: 'usage',
    gauges: [usageRatio],
    read: async () => {
      for (const row of await readUsage()) {
        usageRatio.set({ system: row.system, channel: 'sms' }, row.sms_used / row.sms_limit);
        usageRatio.set({ system: row.system, channel: 'email' }, row.emails_used / row.email_limit);
      }
    },
  });

  const emailRate = deps.emailRate;
  if (emailRate !== undefined) {
    const readRate = cached(emailRate, now);
    const rate = {
      used: gauge('avisa_email_rate_used', 'Slots taken in the last hour (T3.2).'),
      effective: gauge('avisa_email_rate_effective', 'Slots the hourly budget allows.'),
      normalCap: gauge(
        'avisa_email_rate_normal_cap',
        'Slots normal-priority e-mail may take; the rest is kept for high priority.',
      ),
      waiting: gauge(
        'avisa_email_rate_waiting',
        'E-mail jobs ready and waiting for a slot (pg-boss, refreshed about once a minute).',
      ),
      secondsToNextSlot: gauge(
        'avisa_email_rate_seconds_to_next_slot',
        'Seconds until a slot is free; 0 while one is.',
      ),
      coolingDown: gauge(
        'avisa_email_rate_cooling_down',
        '1 while sending is paused after the SMTP server refused for its hourly cap.',
      ),
    };
    sources.push({
      name: 'email-rate',
      gauges: Object.values(rate),
      read: async () => {
        const status = await readRate();
        rate.used.set(status.used);
        rate.effective.set(status.effective);
        rate.normalCap.set(status.normalCap);
        rate.waiting.set(status.waiting);
        rate.secondsToNextSlot.set(status.secondsToNextSlot);
        const until = status.coolingDownUntil;
        rate.coolingDown.set(until !== null && until.getTime() > now() ? 1 : 0);
      },
    });
  }

  const providers = deps.providers ?? [];
  const providerUp = gauge(
    'avisa_provider_up',
    '1 when the provider answered its probe (SMTP login, TCP/TLS connection to Unitel).',
    ['provider'],
  );
  async function probeProviders(): Promise<void> {
    await Promise.all(
      providers.map(async (probe) => {
        try {
          await probe.check();
          providerUp.set({ provider: probe.provider }, 1);
        } catch (error) {
          providerUp.set({ provider: probe.provider }, 0);
          deps.logger.warn('provider probe failed', { provider: probe.provider, error });
        }
      }),
    );
  }

  async function refresh(): Promise<void> {
    sourceUp.reset();
    await Promise.all([
      probeProviders(),
      ...sources.map(async (s) => {
        for (const g of s.gauges) g.reset();
        try {
          await s.read();
          sourceUp.set({ source: s.name }, 1);
        } catch (error) {
          for (const g of s.gauges) g.reset();
          sourceUp.set({ source: s.name }, 0);
          deps.logger.warn('metrics source could not be read', { source: s.name, error });
        }
      }),
    ]);
  }

  return {
    contentType: METRICS_CONTENT_TYPE,
    async render() {
      await refresh();
      return registry.metrics();
    },
  };
}
