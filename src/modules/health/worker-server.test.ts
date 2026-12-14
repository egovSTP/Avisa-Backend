import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { EmailRateStatus } from '../../channels/email/rate-gate.js';
import type { Logger } from '../../logging/logger.js';
import { workerHealthServer, type WorkerHealthDeps } from './worker-server.js';

const STATUS: EmailRateStatus = {
  used: 12,
  effective: 320,
  normalCap: 256,
  secondsToNextSlot: 0,
  coolingDownUntil: new Date('2026-12-14T10:15:00.000Z'),
  waiting: 3,
};

function fakeLogger() {
  return { error: jest.fn(), warn: jest.fn(), info: jest.fn() };
}

let server: Server | undefined;

afterEach(() => {
  server?.close();
  server = undefined;
});

async function serve(deps: Partial<WorkerHealthDeps> = {}) {
  const logger = fakeLogger();
  server = workerHealthServer({
    logger: logger as unknown as Logger,
    readiness: [],
    isShuttingDown: () => false,
    ...deps,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return { logger, url: (path: string) => `http://127.0.0.1:${String(port)}${path}` };
}

describe('worker health server: GET /health/email-rate', () => {
  it('answers 404 when the worker does not work e-mail', async () => {
    const { url } = await serve();
    const response = await fetch(url('/health/email-rate'));
    expect(response.status).toBe(404);
  });

  it('answers 200 with the rate status as JSON', async () => {
    const emailRate = jest.fn(() => Promise.resolve(STATUS));
    const { url } = await serve({ emailRate });

    const response = await fetch(url('/health/email-rate'));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      used: 12,
      effective: 320,
      normalCap: 256,
      secondsToNextSlot: 0,
      coolingDownUntil: '2026-12-14T10:15:00.000Z',
      waiting: 3,
    });
    expect(emailRate).toHaveBeenCalledTimes(1);
  });

  it('answers 503 problem+json, in Portuguese, when the status cannot be read', async () => {
    const failure = new Error('connection terminated');
    const { url, logger } = await serve({ emailRate: () => Promise.reject(failure) });

    const response = await fetch(url('/health/email-rate'));

    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
    expect(await response.json()).toMatchObject({
      status: 503,
      title: 'Serviço indisponível',
      detail: 'Não foi possível ler as métricas de envio de e-mail.',
    });
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), { error: failure });
  });

  it('refuses other methods', async () => {
    const { url } = await serve({ emailRate: () => Promise.resolve(STATUS) });
    const response = await fetch(url('/health/email-rate'), { method: 'POST' });
    expect(response.status).toBe(405);
  });

  it('is under /health, which needs no credentials; /metrics/email-rate is gone', async () => {
    const { url } = await serve({ emailRate: () => Promise.resolve(STATUS) });
    const response = await fetch(url('/metrics/email-rate'));
    expect(response.status).toBe(404);
  });

  it('still answers /health/live', async () => {
    const { url } = await serve({ emailRate: () => Promise.resolve(STATUS) });
    const response = await fetch(url('/health/live'));
    expect(response.status).toBe(200);
  });
});
