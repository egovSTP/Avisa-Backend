/**
 * The mapping table of docs/providers/unitel/status-mapping.md, row by row. The handler
 * against the simulator, over HTTP: tests/integration/unitel-sms.int.test.ts.
 */
import { parseReply, sendSmsRequestBody, type UnitelCallResult } from './unitel-client.js';
import { mapUnitelResult } from './unitel-handler.js';

const reply = (responseCode: number) => ({
  responseCode,
  responseDesc: null,
  msisdn: '2399912345',
  serialNo: '1000000000001',
});
const answer = (httpStatus: number, code: number | null): UnitelCallResult => ({
  kind: 'answer',
  httpStatus,
  reply: code === null ? null : reply(code),
});

describe('mapUnitelResult', () => {
  it.each<[string, UnitelCallResult, string, string | undefined, boolean, boolean]>([
    // name, result, outcome, errorCode, ambiguous, configFault
    ['HTTP 200, ResponseCode 1', answer(200, 1), 'sent', undefined, false, false],
    [
      'HTTP 200, ResponseCode 70001 (queued for later)',
      answer(200, 70001),
      'sent',
      undefined,
      false,
      false,
    ],
    ['ResponseCode -2', answer(200, -2), 'failed', 'UNITEL_-2', false, true],
    ['ResponseCode -100', answer(200, -100), 'failed', 'UNITEL_-100', false, true],
    ['ResponseCode -2 with HTTP 401', answer(401, -2), 'failed', 'UNITEL_-2', false, true],
    ['undocumented ResponseCode', answer(200, 7), 'failed', 'UNITEL_7', false, false],
    [
      'HTTP 200, unreadable body',
      answer(200, null),
      'retry',
      'UNITEL_UNREADABLE_ANSWER',
      true,
      false,
    ],
    ['HTTP 400', answer(400, null), 'failed', 'UNITEL_HTTP_400', false, true],
    ['HTTP 401', answer(401, null), 'failed', 'UNITEL_HTTP_401', false, true],
    ['HTTP 403', answer(403, null), 'failed', 'UNITEL_HTTP_403', false, true],
    ['HTTP 404', answer(404, null), 'retry', 'UNITEL_HTTP_404', false, true],
    ['HTTP 408', answer(408, null), 'retry', 'UNITEL_HTTP_408', false, false],
    ['HTTP 429', answer(429, null), 'retry', 'UNITEL_HTTP_429', false, false],
    ['HTTP 422', answer(422, null), 'failed', 'UNITEL_HTTP_422', false, false],
    ['HTTP 500', answer(500, null), 'retry', 'UNITEL_HTTP_500', false, false],
    ['HTTP 503', answer(503, null), 'retry', 'UNITEL_HTTP_503', false, false],
    ['HTTP 504', answer(504, null), 'retry', 'UNITEL_HTTP_504', true, false],
    ['HTTP 302', answer(302, null), 'retry', 'UNITEL_HTTP_302', false, true],
    [
      'connect timeout',
      { kind: 'no-answer', sent: false, reason: 'connect-timeout' },
      'retry',
      'UNITEL_CONNECT_TIMEOUT',
      false,
      false,
    ],
    [
      'connection refused',
      { kind: 'no-answer', sent: false, reason: 'connection', code: 'ECONNREFUSED' },
      'retry',
      'UNITEL_UNREACHABLE',
      false,
      false,
    ],
    [
      'total timeout before the request left',
      { kind: 'no-answer', sent: false, reason: 'timeout' },
      'retry',
      'UNITEL_CONNECT_TIMEOUT',
      false,
      false,
    ],
    [
      'timeout after the request was sent',
      { kind: 'no-answer', sent: true, reason: 'timeout' },
      'retry',
      'UNITEL_TIMEOUT',
      true,
      false,
    ],
    [
      'connection lost after the request was sent',
      { kind: 'no-answer', sent: true, reason: 'connection', code: 'ECONNRESET' },
      'retry',
      'UNITEL_CONNECTION_LOST',
      true,
      false,
    ],
    [
      'aborted after the request was sent',
      { kind: 'no-answer', sent: true, reason: 'aborted' },
      'retry',
      'UNITEL_ABORTED',
      true,
      false,
    ],
  ])('%s', (_name, result, outcome, errorCode, ambiguous, configFault) => {
    const mapped = mapUnitelResult(result);
    expect(mapped.outcome).toBe(outcome);
    expect(mapped.errorCode).toBe(errorCode);
    expect(mapped.ambiguous).toBe(ambiguous);
    expect(mapped.configFault).toBe(configFault);
  });
});

describe('parseReply', () => {
  it('reads the documented array of one object, numbers included', () => {
    expect(
      parseReply(
        '[{"ResponseHeader":{"ResponseCode":1,"ResponseDesc":"Operation successfull"},' +
          '"ResponseBody":{"Msisdn":2389100140,"SerialNo":12345678821}}]',
      ),
    ).toEqual({
      responseCode: 1,
      responseDesc: 'Operation successfull',
      msisdn: '2389100140',
      serialNo: '12345678821',
    });
  });

  it('accepts a bare object, a code as a string and a missing body', () => {
    expect(parseReply('{"ResponseHeader":{"ResponseCode":"-100"}}')).toEqual({
      responseCode: -100,
      responseDesc: null,
      msisdn: null,
      serialNo: null,
    });
  });

  it.each(['', 'not json', '[]', '{"error":{"code":"X"}}', '[{"ResponseHeader":{}}]'])(
    'is null for %j',
    (body) => {
      expect(parseReply(body)).toBeNull();
    },
  );
});

describe('sendSmsRequestBody', () => {
  it('spells the fields as Unitel does', () => {
    const body = sendSmsRequestBody(
      {
        userId: 'u',
        userName: 'n',
        canalCode: 'c',
        rolesName: 'r',
        password: 'p',
        remoteIp: '10.0.0.5',
      },
      { clientId: 'cid', token: 't', serialNo: '1000000000001', msisdn: '2399912345', text: 'Olá' },
    );
    expect(body).toEqual({
      OperationRequest: {
        RequestHeader: {
          User: { UserID: 'u' },
          RemoteHost: { RemoteIP: '10.0.0.5' },
          Autorization: { UserName: 'n', CanalCode: 'c', RolesName: 'r', Password: 'p' },
          Token: { TokenID: 't' },
        },
        RequestBody: {
          SMSA2P: { SerialNo: '1000000000001', Msisdn: '2399912345', Txt: 'Olá', ClientID: 'cid' },
        },
      },
    });
  });
});
