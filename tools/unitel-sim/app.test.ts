import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createSimApp, maskPhone } from './app.js';
import { behaviourFromEnv, DEFAULT_BEHAVIOUR, type Behaviour } from './behaviour.js';
import {
  SEND_PATH,
  errorResponseSchema,
  sendResponseSchema,
  statusPath,
  statusResponseSchema,
} from './contract.js';

const SMS = { from: 'AVISA', to: '+239 991 2345', text: 'O seu codigo e 482913' };

let server: Server;
let baseUrl: string;
let clock: number;
let logLines: Record<string, unknown>[];

async function start(overrides: Partial<Behaviour> = {}): Promise<void> {
  clock = Date.UTC(2026, 11, 10, 12, 0, 0);
  logLines = [];
  const app = createSimApp({
    behaviour: { ...DEFAULT_BEHAVIOUR, ...overrides },
    now: () => clock,
    log: (line) => logLines.push(line),
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function call(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function send(): Promise<string> {
  const res = await call('POST', SEND_PATH, SMS);
  expect(res.status).toBe(200);
  return sendResponseSchema.parse(await res.json()).messageId;
}

async function status(messageId: string) {
  const res = await call('GET', statusPath(messageId));
  expect(res.status).toBe(200);
  return statusResponseSchema.parse(await res.json());
}

describe('Unitel simulator: sending', () => {
  it('accepts an SMS and reports delivered after the delay', async () => {
    await start({ outcome: 'delivered', deliveryDelayMs: 2_000 });
    const messageId = await send();

    expect((await status(messageId)).status).toBe('accepted');
    clock += 1_999;
    expect((await status(messageId)).status).toBe('accepted');
    clock += 1;
    expect(await status(messageId)).toEqual({
      messageId,
      status: 'delivered',
      updatedAt: new Date(clock).toISOString(),
    });
  });

  it('reports failed with a reason when set to fail', async () => {
    await start({ outcome: 'failed', deliveryDelayMs: 0 });
    const messageId = await send();

    expect(await status(messageId)).toMatchObject({
      status: 'failed',
      reason: 'SIMULATED_FAILURE',
    });
  });

  it('keeps the status at accepted when the outcome is none', async () => {
    await start({ outcome: 'none', deliveryDelayMs: 0 });
    const messageId = await send();
    clock += 3_600_000;

    expect((await status(messageId)).status).toBe('accepted');
  });

  it('rejects a request without the required fields', async () => {
    await start();
    const res = await call('POST', SEND_PATH, { from: 'AVISA', text: '' });

    expect(res.status).toBe(400);
    const body = errorResponseSchema.parse(await res.json());
    expect(body.error.code).toBe('INVALID_REQUEST');
    expect(body.error.message).toContain('to');
  });

  it('answers malformed JSON in the error shape', async () => {
    await start();
    const res = await fetch(`${baseUrl}${SEND_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"from":',
    });

    expect(res.status).toBe(400);
    expect(errorResponseSchema.parse(await res.json()).error.code).toBe('INVALID_REQUEST');
  });

  it('answers 404 for an unknown messageId', async () => {
    await start();
    const res = await call('GET', statusPath('sim-unknown'));

    expect(res.status).toBe(404);
    expect(errorResponseSchema.parse(await res.json()).error.code).toBe('NOT_FOUND');
  });
});

describe('Unitel simulator: failure switches', () => {
  it('answers with the configured error status in error mode and stores nothing', async () => {
    await start({ sendMode: 'error', errorStatus: 502 });
    const res = await call('POST', SEND_PATH, SMS);

    expect(res.status).toBe(502);
    expect(errorResponseSchema.parse(await res.json()).error.code).toBe('SIMULATED_ERROR');
    expect(await (await call('GET', '/admin/messages')).json()).toEqual([]);
  });

  it('never answers in timeout mode, then drops the connection', async () => {
    await start({ sendMode: 'timeout', timeoutMs: 50 });

    await expect(call('POST', SEND_PATH, SMS)).rejects.toThrow();
    expect(await (await call('GET', '/admin/messages')).json()).toEqual([]);
  });

  it('can accept the message even though the answer is lost', async () => {
    await start({ sendMode: 'timeout', timeoutMs: 50, acceptOnTimeout: true });

    await expect(call('POST', SEND_PATH, SMS)).rejects.toThrow();
    const stored = (await (await call('GET', '/admin/messages')).json()) as unknown[];
    expect(stored).toHaveLength(1);
  });

  it('switches mode through the admin endpoint and resets to the start-up behaviour', async () => {
    await start();
    const patched = await call('PATCH', '/admin/behaviour', { sendMode: 'error' });
    expect(patched.status).toBe(200);
    expect((await call('POST', SEND_PATH, SMS)).status).toBe(503);

    const reset = await call('POST', '/admin/reset');
    expect(await reset.json()).toEqual(DEFAULT_BEHAVIOUR);
    expect((await call('POST', SEND_PATH, SMS)).status).toBe(200);
  });

  it('applies a behaviour change only to messages accepted after it', async () => {
    await start({ outcome: 'delivered', deliveryDelayMs: 0 });
    const before = await send();
    await call('PATCH', '/admin/behaviour', { outcome: 'failed' });
    const after = await send();

    expect((await status(before)).status).toBe('delivered');
    expect((await status(after)).status).toBe('failed');
  });

  it('rejects unknown or invalid behaviour fields', async () => {
    await start();

    expect((await call('PATCH', '/admin/behaviour', { sendMode: 'explode' })).status).toBe(400);
    expect((await call('PATCH', '/admin/behaviour', { colour: 'red' })).status).toBe(400);
    expect(await (await call('GET', '/admin/behaviour')).json()).toEqual(DEFAULT_BEHAVIOUR);
  });
});

describe('Unitel simulator: personal data', () => {
  it('never logs the message text or the full phone number', async () => {
    await start();
    await send();

    const logged = JSON.stringify(logLines);
    expect(logged).not.toContain(SMS.text);
    expect(logged).not.toContain('9912345');
    expect(logged).toContain('23***45');
  });

  it.each([
    ['+239 991 2345', '23***45'],
    ['9912345', '99***45'],
    ['1234', '***'],
  ])('masks %s as %s', (phone, masked) => {
    expect(maskPhone(phone)).toBe(masked);
  });
});

describe('Unitel simulator: configuration from the environment', () => {
  it('uses the defaults when nothing is set', () => {
    expect(behaviourFromEnv({})).toEqual(DEFAULT_BEHAVIOUR);
  });

  it('reads every SIM_* variable', () => {
    expect(
      behaviourFromEnv({
        SIM_SEND_MODE: 'timeout',
        SIM_ERROR_STATUS: '500',
        SIM_TIMEOUT_MS: '1000',
        SIM_ACCEPT_ON_TIMEOUT: 'true',
        SIM_DELIVERY_OUTCOME: 'failed',
        SIM_DELIVERY_DELAY_MS: '0',
        SIM_PORT: '4010',
      }),
    ).toEqual({
      sendMode: 'timeout',
      errorStatus: 500,
      timeoutMs: 1000,
      acceptOnTimeout: true,
      outcome: 'failed',
      deliveryDelayMs: 0,
    });
  });

  it('lists every invalid variable', () => {
    expect(() =>
      behaviourFromEnv({ SIM_SEND_MODE: 'sometimes', SIM_DELIVERY_DELAY_MS: 'soon' }),
    ).toThrow(/SIM_SEND_MODE[\s\S]*SIM_DELIVERY_DELAY_MS/);
  });
});
