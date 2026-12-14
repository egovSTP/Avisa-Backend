import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createSimApp, maskPhone, type StoredMessage } from './app.js';
import { behaviourFromEnv, DEFAULT_BEHAVIOUR, type Behaviour } from './behaviour.js';
import {
  RESPONSE_CODES,
  SEND_PATH,
  errorResponseSchema,
  sendResponseSchema,
  type SendRequest,
} from './contract.js';

const TEXT = 'O seu codigo e 482913';

function request(
  overrides: { serialNo?: string; clientId?: string; token?: string; remoteIp?: string } = {},
): SendRequest {
  return {
    OperationRequest: {
      RequestHeader: {
        User: { UserID: 'avisa' },
        RemoteHost: { RemoteIP: overrides.remoteIp ?? '10.0.0.5' },
        Autorization: {
          UserName: 'avisa-app',
          CanalCode: 'SMSGW',
          RolesName: 'SMSGW',
          Password: 'sim-password',
        },
        Token: { TokenID: overrides.token ?? 'token-gov' },
      },
      RequestBody: {
        SMSA2P: {
          SerialNo: overrides.serialNo ?? '1000000000001',
          Msisdn: '2399912345',
          Txt: TEXT,
          ClientID: overrides.clientId ?? 'client-gov',
        },
      },
    },
  };
}

let server: Server;
let baseUrl: string;
let clock: number;
let logLines: Record<string, unknown>[];

async function start(overrides: Partial<Behaviour> = {}): Promise<void> {
  clock = Date.UTC(2026, 11, 14, 12, 0, 0);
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

async function send(body: SendRequest = request()) {
  const res = await call('POST', SEND_PATH, body);
  expect(res.status).toBe(200);
  const [reply] = sendResponseSchema.parse(await res.json());
  if (reply === undefined) throw new Error('empty answer');
  return reply;
}

async function messages(): Promise<StoredMessage[]> {
  return (await (await call('GET', '/admin/messages')).json()) as StoredMessage[];
}

describe('Unitel simulator: sending', () => {
  it('accepts an SMS and echoes the number and SerialNo as numbers', async () => {
    await start();

    expect(await send()).toEqual({
      ResponseHeader: { ResponseCode: 1, ResponseDesc: 'Operation successfull' },
      ResponseBody: { Msisdn: 2399912345, SerialNo: 1000000000001 },
    });
    expect(await messages()).toEqual([
      {
        serialNo: '1000000000001',
        clientId: 'client-gov',
        msisdn: '23***45',
        length: TEXT.length,
        acceptedAt: new Date(clock).toISOString(),
      },
    ]);
  });

  it('keeps every send, even with a SerialNo already seen', async () => {
    await start();
    await send();
    await send();

    expect((await messages()).map((m) => m.serialNo)).toEqual(['1000000000001', '1000000000001']);
  });

  it('refuses a token that does not match its ClientID with -2', async () => {
    await start({ accounts: { 'client-gov': 'token-gov' } });

    expect((await send(request({ token: 'token-other' }))).ResponseHeader.ResponseCode).toBe(
      RESPONSE_CODES.tokenMismatch,
    );
    expect((await send()).ResponseHeader.ResponseCode).toBe(RESPONSE_CODES.accepted);
    expect(await messages()).toHaveLength(1);
  });

  it('refuses an IP that is not allowed with -100', async () => {
    await start({ allowedIps: ['10.0.0.5'] });

    expect((await send(request({ remoteIp: '10.0.0.9' }))).ResponseHeader.ResponseCode).toBe(
      RESPONSE_CODES.ipRejected,
    );
    expect(await messages()).toEqual([]);
  });

  it('rejects a request without the required fields', async () => {
    await start();
    const body = request();
    const withoutText: Partial<SendRequest['OperationRequest']['RequestBody']['SMSA2P']> = {
      ...body.OperationRequest.RequestBody.SMSA2P,
    };
    delete withoutText.Txt;
    const res = await call('POST', SEND_PATH, {
      OperationRequest: { ...body.OperationRequest, RequestBody: { SMSA2P: withoutText } },
    });

    expect(res.status).toBe(400);
    const error = errorResponseSchema.parse(await res.json());
    expect(error.error.code).toBe('INVALID_REQUEST');
    expect(error.error.message).toContain('Txt');
  });

  it('answers malformed JSON in the error shape', async () => {
    await start();
    const res = await fetch(`${baseUrl}${SEND_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"OperationRequest":',
    });

    expect(res.status).toBe(400);
    expect(errorResponseSchema.parse(await res.json()).error.code).toBe('INVALID_REQUEST');
  });

  it('answers 404 outside the base path', async () => {
    await start();
    expect((await call('POST', '/send_sms', request())).status).toBe(404);
  });
});

describe('Unitel simulator: failure switches', () => {
  it('accepts and answers 70001 (queued for later delivery) in later mode', async () => {
    await start({ sendMode: 'later' });

    expect((await send()).ResponseHeader).toEqual({
      ResponseCode: 70001,
      ResponseDesc: 'Queued for later delivery',
    });
    expect(await messages()).toHaveLength(1);
  });

  it('answers any ResponseCode in code mode and stores nothing', async () => {
    await start({ sendMode: 'code', responseCode: -999 });

    expect((await send()).ResponseHeader).toEqual({
      ResponseCode: -999,
      ResponseDesc: 'Simulated response code',
    });
    expect(await messages()).toEqual([]);
  });

  it('answers with the configured error status in error mode and stores nothing', async () => {
    await start({ sendMode: 'error', errorStatus: 502 });
    const res = await call('POST', SEND_PATH, request());

    expect(res.status).toBe(502);
    expect(errorResponseSchema.parse(await res.json()).error.code).toBe('SIMULATED_ERROR');
    expect(await messages()).toEqual([]);
  });

  it('never answers in timeout mode, then drops the connection', async () => {
    await start({ sendMode: 'timeout', timeoutMs: 50 });

    await expect(call('POST', SEND_PATH, request())).rejects.toThrow();
    expect(await messages()).toEqual([]);
  });

  it('can accept the message even though the answer is lost', async () => {
    await start({ sendMode: 'timeout', timeoutMs: 50, acceptOnTimeout: true });

    await expect(call('POST', SEND_PATH, request())).rejects.toThrow();
    expect(await messages()).toHaveLength(1);
  });

  it('switches mode through the admin endpoint and resets to the start-up behaviour', async () => {
    await start();
    const patched = await call('PATCH', '/admin/behaviour', { sendMode: 'error' });
    expect(patched.status).toBe(200);
    expect((await call('POST', SEND_PATH, request())).status).toBe(503);

    const reset = await call('POST', '/admin/reset');
    expect(await reset.json()).toEqual(DEFAULT_BEHAVIOUR);
    expect((await call('POST', SEND_PATH, request())).status).toBe(200);
  });

  it('rejects unknown or invalid behaviour fields', async () => {
    await start();

    expect((await call('PATCH', '/admin/behaviour', { sendMode: 'explode' })).status).toBe(400);
    expect((await call('PATCH', '/admin/behaviour', { colour: 'red' })).status).toBe(400);
    expect(await (await call('GET', '/admin/behaviour')).json()).toEqual(DEFAULT_BEHAVIOUR);
  });
});

describe('Unitel simulator: personal data and secrets', () => {
  it('never logs the text, the full number, the password or the token', async () => {
    await start({ accounts: { 'client-gov': 'token-gov' } });
    await send();
    await call('PATCH', '/admin/behaviour', { sendMode: 'ok' });

    const logged = JSON.stringify(logLines);
    expect(logged).not.toContain(TEXT);
    expect(logged).not.toContain('9912345');
    expect(logged).not.toContain('sim-password');
    expect(logged).not.toContain('token-gov');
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
        SIM_SEND_MODE: 'code',
        SIM_RESPONSE_CODE: '-100',
        SIM_ERROR_STATUS: '500',
        SIM_TIMEOUT_MS: '1000',
        SIM_ACCEPT_ON_TIMEOUT: 'true',
        SIM_ACCOUNTS: 'client-gov:token-gov, client-imp:token-imp',
        SIM_ALLOWED_IPS: '10.0.0.5, 10.0.0.6',
        SIM_PORT: '4010',
      }),
    ).toEqual({
      sendMode: 'code',
      responseCode: -100,
      errorStatus: 500,
      timeoutMs: 1000,
      acceptOnTimeout: true,
      accounts: { 'client-gov': 'token-gov', 'client-imp': 'token-imp' },
      allowedIps: ['10.0.0.5', '10.0.0.6'],
    });
  });

  it('lists every invalid variable', () => {
    expect(() =>
      behaviourFromEnv({ SIM_SEND_MODE: 'sometimes', SIM_ACCOUNTS: 'client-without-token' }),
    ).toThrow(/SIM_SEND_MODE[\s\S]*SIM_ACCOUNTS/);
  });
});
