import { EnvValidationError } from './env.js';
import { parseUnitelConfig, senderEnvKey, serialNo } from './unitel.js';

const VALID = {
  UNITEL_BASE_URL: 'http://esb.example.cv:80/smsa2pEmpresarial/',
  UNITEL_USER_ID: 'avisa',
  UNITEL_USER_NAME: 'avisa-app',
  UNITEL_CANAL_CODE: 'SMSGW',
  UNITEL_ROLES_NAME: 'SMSGW',
  UNITEL_PASSWORD: 'secret-password',
  UNITEL_REMOTE_IP: '196.0.0.10',
  UNITEL_SENDERS: 'GOV.ST, IMPOSTOS',
  UNITEL_SENDER_GOV_ST_CLIENT_ID: 'c-gov',
  UNITEL_SENDER_GOV_ST_TOKEN: 'secret-token-gov',
  UNITEL_SENDER_IMPOSTOS_CLIENT_ID: 'c-imp',
  UNITEL_SENDER_IMPOSTOS_TOKEN: 'secret-token-imp',
};

function problemsOf(raw: Record<string, string | undefined>): readonly string[] {
  try {
    parseUnitelConfig(raw);
  } catch (error) {
    if (error instanceof EnvValidationError) return error.problems;
    throw error;
  }
  throw new Error('expected an EnvValidationError');
}

describe('parseUnitelConfig', () => {
  it('is null when UNITEL_BASE_URL is not set (or blank)', () => {
    expect(parseUnitelConfig({})).toBeNull();
    expect(parseUnitelConfig({ UNITEL_BASE_URL: ' ', UNITEL_PASSWORD: 'x' })).toBeNull();
  });

  it('reads the shared credentials, one account per Sender ID and the defaults', () => {
    const config = parseUnitelConfig(VALID);

    expect(config).toMatchObject({
      baseUrl: 'http://esb.example.cv:80/smsa2pEmpresarial',
      connectTimeoutMs: 2_000,
      timeoutMs: 5_000,
      serialPrefix: '1',
      credentials: {
        userId: 'avisa',
        userName: 'avisa-app',
        canalCode: 'SMSGW',
        rolesName: 'SMSGW',
        password: 'secret-password',
        remoteIp: '196.0.0.10',
      },
    });
    expect([...(config?.accounts.values() ?? [])]).toEqual([
      { senderId: 'GOV.ST', clientId: 'c-gov', token: 'secret-token-gov' },
      { senderId: 'IMPOSTOS', clientId: 'c-imp', token: 'secret-token-imp' },
    ]);
  });

  it('lists every missing variable, by name, and never echoes a value', () => {
    const problems = problemsOf({
      ...VALID,
      UNITEL_PASSWORD: undefined,
      UNITEL_REMOTE_IP: 'not-an-ip',
      UNITEL_SENDER_IMPOSTOS_TOKEN: '',
    });

    expect(problems).toEqual([
      'UNITEL_PASSWORD: is required but missing',
      'UNITEL_REMOTE_IP: must be an IP address',
      'UNITEL_SENDER_IMPOSTOS_TOKEN: is required but missing',
    ]);
    expect(JSON.stringify(problems)).not.toContain('not-an-ip');
  });

  it('refuses Sender IDs whose variable names would clash', () => {
    expect(problemsOf({ ...VALID, UNITEL_SENDERS: 'GOV.ST,GOV-ST' })).toEqual([
      'UNITEL_SENDERS: GOV.ST and GOV-ST share the variable prefix GOV_ST',
    ]);
  });

  it('keeps the connection timeout below the total, both well under 10 s', () => {
    expect(
      problemsOf({ ...VALID, UNITEL_CONNECT_TIMEOUT_MS: '3000', UNITEL_TIMEOUT_MS: '3000' }),
    ).toEqual(['UNITEL_CONNECT_TIMEOUT_MS: must be shorter than UNITEL_TIMEOUT_MS']);
    expect(problemsOf({ ...VALID, UNITEL_TIMEOUT_MS: '10000' })).toEqual([
      'UNITEL_TIMEOUT_MS: must be a whole number of milliseconds between 500 and 8000',
    ]);
  });

  it('accepts a serial prefix of 1 to 3 digits not starting with 0', () => {
    expect(parseUnitelConfig({ ...VALID, UNITEL_SERIAL_PREFIX: '29' })?.serialPrefix).toBe('29');
    expect(problemsOf({ ...VALID, UNITEL_SERIAL_PREFIX: '07' })).toEqual([
      'UNITEL_SERIAL_PREFIX: must be 1 to 3 digits, not starting with 0',
    ]);
  });
});

describe('senderEnvKey', () => {
  it.each([
    ['GOV.ST', 'GOV_ST'],
    ['impostos', 'IMPOSTOS'],
    ['.Saúde-STP.', 'SA_DE_STP'],
  ])('%s -> %s', (senderId, key) => {
    expect(senderEnvKey(senderId)).toBe(key);
  });
});

describe('serialNo', () => {
  it('is the prefix and the serial padded to 12 digits', () => {
    expect(serialNo({ serialPrefix: '1' }, '42')).toBe('1000000000042');
    expect(serialNo({ serialPrefix: '999' }, '999999999999')).toBe('999999999999999');
  });

  it('stays exact as a JSON number', () => {
    const longest = serialNo({ serialPrefix: '999' }, '999999999999');
    expect(String(Number(longest))).toBe(longest);
  });

  it('refuses a serial that does not fit', () => {
    expect(() => serialNo({ serialPrefix: '1' }, '1000000000000')).toThrow(/out of range/);
  });
});
