/**
 * API process entry point.
 *
 * Scaffold only: it validates the configuration and stops. The Express app,
 * logging and /health arrive in T0.3.
 */
import { loadEnvOrExit } from './config/env.js';

const env = loadEnvOrExit();

process.stdout.write(
  `avisa-api: configuration valid (NODE_ENV=${env.NODE_ENV}, PORT=${String(env.PORT)}). ` +
    'No HTTP server yet: it arrives in T0.3.\n',
);
