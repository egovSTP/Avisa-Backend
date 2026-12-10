/**
 * The PostgreSQL connection pool (node-postgres). Prisma will use it through its pg
 * adapter when the schema arrives; until then it serves the readiness check.
 */
import pg from 'pg';
import type { Logger } from '../logging/logger.js';
import type { ReadinessCheck } from '../modules/health/service.js';

export interface PoolOptions {
  databaseUrl: string;
  /** Shown in pg_stat_activity: avisa-api, avisa-worker. */
  applicationName: string;
  logger: Logger;
  max?: number;
}

export function createPool(options: PoolOptions): pg.Pool {
  const pool = new pg.Pool({
    connectionString: options.databaseUrl,
    application_name: options.applicationName,
    max: options.max ?? 10,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 30_000,
  });
  // An idle connection that breaks (database restart) emits here; unhandled, it would
  // crash the process. The pool replaces the connection on the next query.
  pool.on('error', (error) => {
    options.logger.warn('idle database connection failed', { error });
  });
  return pool;
}

export function databaseCheck(pool: pg.Pool): ReadinessCheck {
  return {
    name: 'database',
    check: async () => {
      await pool.query('SELECT 1');
    },
  };
}
