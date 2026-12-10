/**
 * Worker process entry point: the delivery workers that take jobs from the queue.
 *
 * Scaffold only: it validates the configuration and stops. The pg-boss queue and
 * the channel workers arrive in T1.4.
 */
import { loadEnvOrExit } from './config/env.js';

const env = loadEnvOrExit();

process.stdout.write(
  `avisa-worker: configuration valid (NODE_ENV=${env.NODE_ENV}). ` +
    'No workers yet: they arrive in T1.4.\n',
);
