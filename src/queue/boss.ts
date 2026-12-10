/**
 * pg-boss in a long-running process: started in the background with retries, stopped
 * on shutdown, and reported to the readiness check.
 *
 * pg-boss never installs or migrates its own schema here (migrate: false,
 * createSchema: false). The runtime role avisa_app has data privileges only (T0.2);
 * creating and upgrading the pgboss schema is a migration's job, run as avisa_migrator.
 * Until that schema exists, start() fails and the process stays not ready.
 */
import { PgBoss, type ConstructorOptions } from 'pg-boss';
import type { Logger } from '../logging/logger.js';
import type { ReadinessCheck } from '../modules/health/service.js';

export const PGBOSS_SCHEMA = 'pgboss';

export interface QueueRuntimeOptions {
  databaseUrl: string;
  applicationName: string;
  logger: Logger;
  schema?: string;
  /** Extra pg-boss options for this process (the workers will enable maintenance). */
  boss?: Partial<ConstructorOptions>;
  /** First wait between start attempts; doubles up to maxRetryDelayMs. */
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
}

export interface QueueRuntime {
  /** Starts in the background; failures are logged and retried until stop(). */
  start(): void;
  /** Resolves once pg-boss has started (or rejects if stop() comes first). */
  started(): Promise<PgBoss>;
  readonly isStarted: boolean;
  stop(): Promise<void>;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function createQueueRuntime(options: QueueRuntimeOptions): QueueRuntime {
  const { logger } = options;
  const stopping = new AbortController();
  const isStopping = (): boolean => stopping.signal.aborted;
  let boss: PgBoss | undefined;
  let isStarted = false;
  let loop: Promise<void> | undefined;
  let resolveStarted: (boss: PgBoss) => void = () => undefined;
  let rejectStarted: (error: Error) => void = () => undefined;
  const startedPromise = new Promise<PgBoss>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });
  startedPromise.catch(() => undefined); // nobody may be waiting

  function create(): PgBoss {
    const instance = new PgBoss({
      connectionString: options.databaseUrl,
      application_name: options.applicationName,
      schema: options.schema ?? PGBOSS_SCHEMA,
      migrate: false,
      createSchema: false,
      supervise: false,
      schedule: false,
      max: 5,
      ...options.boss,
    });
    instance.on('error', (error) => {
      logger.error('pg-boss error', { error });
    });
    return instance;
  }

  async function run(): Promise<void> {
    let delay = options.retryDelayMs ?? 1_000;
    const maxDelay = options.maxRetryDelayMs ?? 30_000;
    while (!isStopping()) {
      const instance = create();
      try {
        await instance.start();
      } catch (error) {
        logger.warn('pg-boss could not start; retrying', { error, retryInMs: delay });
        await instance.stop({ graceful: false }).catch(() => undefined);
        await sleep(delay, stopping.signal);
        delay = Math.min(delay * 2, maxDelay);
        continue;
      }
      if (isStopping()) {
        await instance.stop({ graceful: false }).catch(() => undefined);
        return;
      }
      boss = instance;
      isStarted = true;
      instance.on('stopped', () => {
        isStarted = false;
      });
      logger.info('pg-boss started', { schema: options.schema ?? PGBOSS_SCHEMA });
      resolveStarted(instance);
      return;
    }
  }

  return {
    start() {
      loop ??= run();
    },
    started: () => startedPromise,
    get isStarted() {
      return isStarted;
    },
    async stop() {
      stopping.abort();
      rejectStarted(new Error('the queue was stopped before it started'));
      await loop;
      if (boss !== undefined) {
        await boss.stop({ graceful: true, timeout: 10_000 });
        isStarted = false;
        logger.info('pg-boss stopped');
      }
    },
  };
}

export function queueCheck(runtime: QueueRuntime): ReadinessCheck {
  return {
    name: 'queue',
    check: () =>
      runtime.isStarted ? Promise.resolve() : Promise.reject(new Error('pg-boss is not started')),
  };
}
