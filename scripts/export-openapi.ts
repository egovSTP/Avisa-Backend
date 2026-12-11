/**
 * Writes the API's OpenAPI document to a file, without a database or any other service:
 *
 *   npm run openapi:export                  -> dist/openapi.json
 *   npm run openapi:export -- path/to.json
 *
 * It builds the same app as the server (same feature list, src/features.ts, with services
 * that refuse every call), serves it
 * on a random local port for a moment and saves what GET /openapi.json returns.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import winston from 'winston';
import { createApp } from '../src/app.js';
import { refuseAllAuthenticators } from '../src/auth/index.js';
import { createFeatures, documentationOnlyDeps } from '../src/features.js';
import { createLogger } from '../src/logging/logger.js';

const target = resolve(process.argv[2] ?? 'dist/openapi.json');

const logger = createLogger({
  level: 'error',
  service: 'openapi-export',
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
  transports: [new winston.transports.Console({ silent: true })],
});
// Only GET /openapi.json is called, so no request is ever authenticated here.
const app = createApp({
  nodeEnv: 'production',
  logger,
  readiness: [],
  authenticators: refuseAllAuthenticators(),
  features: createFeatures(documentationOnlyDeps()),
});

const server = app.listen(0, '127.0.0.1');
await new Promise<void>((done) => server.once('listening', done));
try {
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${String(port)}/openapi.json`);
  if (!res.ok) throw new Error(`GET /openapi.json answered HTTP ${String(res.status)}`);
  const document = (await res.json()) as { openapi: string; paths: Record<string, unknown> };

  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(document, null, 2)}\n`);
  process.stdout.write(
    `OpenAPI ${document.openapi} with ${String(Object.keys(document.paths).length)} path(s) written to ${target}\n`,
  );
} finally {
  server.close();
}
