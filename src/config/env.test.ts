import { apiDocsEnabled, EnvValidationError, parseEnv } from './env.js';

const valid = {
  DATABASE_URL: 'postgresql://avisa:secret-password@localhost:5432/avisa',
  AUTENTICA_ISSUER: 'https://autentica.gov.st/realms/gov',
  AUTENTICA_CLIENT_ID: 'avisa',
};

function validationError(raw: Record<string, string | undefined>): EnvValidationError {
  try {
    parseEnv(raw);
  } catch (error) {
    if (error instanceof EnvValidationError) return error;
    throw error;
  }
  throw new Error('expected parseEnv to throw EnvValidationError');
}

describe('parseEnv', () => {
  it('rejects a missing required variable and names it', () => {
    const error = validationError({});

    expect(error.problems).toContain('DATABASE_URL: is required but missing');
    expect(error.message).toContain('DATABASE_URL: is required but missing');
    expect(error.message).toContain('See .env.example');
  });

  it('treats an empty value as missing', () => {
    const error = validationError({ ...valid, DATABASE_URL: '  ' });

    expect(error.problems).toEqual(['DATABASE_URL: is required but missing']);
  });

  it('lists every problem at once', () => {
    const error = validationError({ PORT: 'abc', NODE_ENV: 'staging' });

    expect(error.problems).toEqual(
      expect.arrayContaining([
        'DATABASE_URL: is required but missing',
        'AUTENTICA_ISSUER: is required but missing',
        'AUTENTICA_CLIENT_ID: is required but missing',
        'PORT: must be a whole number between 1 and 65535',
        'NODE_ENV: must be one of: development, test, production',
      ]),
    );
    expect(error.problems).toHaveLength(5);
  });

  it('never echoes the values it rejects', () => {
    const error = validationError({ ...valid, DATABASE_URL: 'mysql://root:hunter2@db/avisa' });

    expect(error.problems).toEqual([
      'DATABASE_URL: must be a PostgreSQL connection URL (postgresql://...)',
    ]);
    expect(error.message).not.toContain('hunter2');
  });

  it('applies defaults to optional variables', () => {
    expect(parseEnv(valid)).toEqual({
      NODE_ENV: 'development',
      PORT: 4000,
      LOG_LEVEL: 'info',
      DATABASE_URL: valid.DATABASE_URL,
      API_KEY_HEADER: 'X-API-Key',
      PDI_GATEWAY_SECRET_HEADER: 'x-pdi-gateway-secret',
      AUTENTICA_ISSUER: valid.AUTENTICA_ISSUER,
      AUTENTICA_CLIENT_ID: 'avisa',
      AUTENTICA_JWT_ALGORITHMS: ['RS256'],
      AUTH_CLOCK_TOLERANCE_SECONDS: 30,
      AUTH_SERVICE_ACCOUNT_PREFIX: 'service-account-',
      AUTH_CLAIM_INSTITUTION_ID: ['InstitutionId', 'institutionId', 'institution_id'],
      AUTH_CLAIM_INSTITUTION_NAME: ['institutionName', 'institution_name'],
      AUTH_ROLE_ADMIN: 'avisa-admin',
      AUTH_ROLE_INSTITUTION_MANAGER: 'avisa-institution-manager',
      AUTENTICA_SCOPES: 'openid profile email',
      AUTH_POST_LOGOUT_PATH: '/sessao-terminada',
      SESSION_IDLE_MINUTES: 30,
      SESSION_ABSOLUTE_MINUTES: 600,
      CONTENT_RETENTION_DAYS: 90,
      CONFIDENTIAL_RETENTION_DAYS: 30,
      INBOX_PAGE_PATH: '/mensagens',
      SMS_MAX_PARTS: 3,
      DELIVERY_SMS_CONCURRENCY: 5,
      DELIVERY_EMAIL_CONCURRENCY: 5,
      DELIVERY_INAPP_CONCURRENCY: 10,
      DELIVERY_SMS_MAX_ATTEMPTS: 5,
      DELIVERY_EMAIL_MAX_ATTEMPTS: 5,
      DELIVERY_INAPP_MAX_ATTEMPTS: 3,
      PEOPLE_LOOKUP_HOURLY_LIMIT: 30,
      DELIVERY_INAPP_POLLING_INTERVAL_MS: 500,
      DELIVERY_RETRY_DELAY_SECONDS: 30,
      DELIVERY_RETRY_DELAY_MAX_SECONDS: 3600,
      DELIVERY_JOB_EXPIRE_SECONDS: 300,
      DELIVERY_CONFIRMATION_WINDOW_HOURS: 24,
      WEBHOOK_CONCURRENCY: 5,
      WEBHOOK_MAX_ATTEMPTS: 10,
      WEBHOOK_MAX_AGE_HOURS: 24,
      WEBHOOK_RETRY_DELAY_SECONDS: 30,
      WEBHOOK_RETRY_DELAY_MAX_SECONDS: 3600,
      WEBHOOK_TIMEOUT_SECONDS: 10,
      WORKER_HEALTH_PORT: 4001,
      EMAIL_RATE_LIMIT_PER_HOUR: 400,
      EMAIL_RATE_SAFETY_MARGIN: 0.8,
      EMAIL_RATE_PRIORITY_RESERVE: 0.2,
      EMAIL_RATE_COOLDOWN_MINUTES: 15,
      INSTITUTION_API_URL: 'https://api-pdi.gov.st/search/1.0.0',
      INSTITUTION_API_TIMEOUT_SECONDS: 15,
      INSTITUTION_SYNC_CRON: '0 2 * * *',
      RETENTION_PURGE_CRON: '30 3 * * *',
      RETENTION_PURGE_BATCH_SIZE: 500,
      EMAIL_SENDER_ALLOWED_DOMAINS: ['avisa.gov.st'],
      INAPP_LINK_DOMAINS: ['gov.st'],
      ADMIN_TEST_SEND_DAILY_LIMIT: 10,
      LIMIT_REQUESTS_PER_MINUTE: 600,
      LIMIT_SMS_PARTS_PER_DAY: 2000,
      LIMIT_EMAILS_PER_DAY: 5000,
      LIMIT_MESSAGES_PER_RECIPIENT_PER_HOUR: 10,
      AUTENTICA_ADMIN_TIMEOUT_SECONDS: 10,
      AUTENTICA_INSTITUTION_ATTRIBUTE: 'institutionId',
      GROUP_CACHE_SECONDS: 300,
      GROUP_FANOUT_CHUNK_SIZE: 250,
      INBOX_STREAM_HEARTBEAT_SECONDS: 20,
      INBOX_STREAM_MAX_PER_USER: 5,
      INBOX_STREAM_RESUME_LIMIT: 100,
    });
  });

  it('keeps the delivery settings within their ranges', () => {
    expect(() => parseEnv({ ...valid, DELIVERY_SMS_CONCURRENCY: '0' })).toThrow();
    expect(() => parseEnv({ ...valid, DELIVERY_EMAIL_MAX_ATTEMPTS: '21' })).toThrow();
    expect(() => parseEnv({ ...valid, DELIVERY_JOB_EXPIRE_SECONDS: '5' })).toThrow();
    expect(() => parseEnv({ ...valid, DELIVERY_RETRY_DELAY_SECONDS: '1.5' })).toThrow();
    expect(
      parseEnv({ ...valid, DELIVERY_INAPP_MAX_ATTEMPTS: '1' }).DELIVERY_INAPP_MAX_ATTEMPTS,
    ).toBe(1);
  });

  it('keeps the SMS part limit between 1 and 10', () => {
    expect(parseEnv({ ...valid, SMS_MAX_PARTS: '1' }).SMS_MAX_PARTS).toBe(1);
    expect(() => parseEnv({ ...valid, SMS_MAX_PARTS: '0' })).toThrow();
    expect(() => parseEnv({ ...valid, SMS_MAX_PARTS: '11' })).toThrow();
  });

  it('serves the API docs outside production unless told otherwise', () => {
    expect(apiDocsEnabled(parseEnv(valid))).toBe(true);
    expect(apiDocsEnabled(parseEnv({ ...valid, NODE_ENV: 'production' }))).toBe(false);
    expect(
      apiDocsEnabled(parseEnv({ ...valid, NODE_ENV: 'production', API_DOCS_ENABLED: 'true' })),
    ).toBe(true);
    expect(apiDocsEnabled(parseEnv({ ...valid, API_DOCS_ENABLED: 'false' }))).toBe(false);
    expect(validationError({ ...valid, API_DOCS_ENABLED: 'yes' }).problems).toEqual([
      'API_DOCS_ENABLED: must be true or false',
    ]);
  });

  it('keeps content 1 to 3650 days', () => {
    expect(parseEnv({ ...valid, CONTENT_RETENTION_DAYS: '30' }).CONTENT_RETENTION_DAYS).toBe(30);
    for (const bad of ['0', '3651', '7.5', 'noventa']) {
      expect(validationError({ ...valid, CONTENT_RETENTION_DAYS: bad }).problems).toEqual([
        'CONTENT_RETENTION_DAYS: must be a whole number of days between 1 and 3650',
      ]);
    }
  });

  describe('confidential messages (T9.2)', () => {
    const key = Buffer.alloc(32, 7).toString('base64');

    it('keeps confidential content no longer than other content', () => {
      expect(
        parseEnv({ ...valid, CONTENT_RETENTION_DAYS: '20', CONFIDENTIAL_RETENTION_DAYS: '20' })
          .CONFIDENTIAL_RETENTION_DAYS,
      ).toBe(20);
      expect(validationError({ ...valid, CONTENT_RETENTION_DAYS: '20' }).problems).toEqual([
        'CONFIDENTIAL_RETENTION_DAYS: must not be more than CONTENT_RETENTION_DAYS (20)',
      ]);
    });

    it('takes a 32-byte key and earlier keys', () => {
      const env = parseEnv({
        ...valid,
        CONTENT_ENCRYPTION_KEY: key,
        CONTENT_ENCRYPTION_PREVIOUS_KEYS: `${Buffer.alloc(32, 1).toString('base64')}, `,
      });
      expect(env.CONTENT_ENCRYPTION_KEY).toBe(key);
      expect(env.CONTENT_ENCRYPTION_PREVIOUS_KEYS).toHaveLength(1);
      expect(
        validationError({ ...valid, CONTENT_ENCRYPTION_KEY: Buffer.alloc(16).toString('base64') })
          .problems,
      ).toEqual([
        'CONTENT_ENCRYPTION_KEY: must be 32 bytes in base64 (e.g. openssl rand -base64 32)',
      ]);
    });

    it('needs the current key with earlier ones', () => {
      expect(validationError({ ...valid, CONTENT_ENCRYPTION_PREVIOUS_KEYS: key }).problems).toEqual(
        ['CONTENT_ENCRYPTION_KEY: is required with CONTENT_ENCRYPTION_PREVIOUS_KEYS'],
      );
    });
  });

  it('coerces PORT and keeps explicit values', () => {
    const env = parseEnv({ ...valid, NODE_ENV: 'production', PORT: '8080', LOG_LEVEL: 'debug' });

    expect(env).toMatchObject({ NODE_ENV: 'production', PORT: 8080, LOG_LEVEL: 'debug' });
  });

  it('parses the PDI allowlist and refuses anything that is not an IP or CIDR block', () => {
    expect(
      parseEnv({ ...valid, PDI_ALLOWED_IPS: '10.0.0.3, 10.20.0.0/16 ,2001:db8::/32' })
        .PDI_ALLOWED_IPS,
    ).toEqual(['10.0.0.3', '10.20.0.0/16', '2001:db8::/32']);

    for (const bad of ['10.0.0.0/33', 'gateway.pdi', '10.0.0.1/8/1', '::1/129']) {
      expect(validationError({ ...valid, PDI_ALLOWED_IPS: bad }).problems).toEqual([
        'PDI_ALLOWED_IPS: must be a comma-separated list of IP addresses or CIDR blocks',
      ]);
    }
  });

  it('refuses a short PDI gateway secret without echoing it', () => {
    const error = validationError({ ...valid, PDI_GATEWAY_SECRET: 'short-secret' });

    expect(error.problems).toEqual([
      'PDI_GATEWAY_SECRET: must be at least 32 characters (e.g. openssl rand -hex 32)',
    ]);
    expect(error.message).not.toContain('short-secret');
  });

  it('refuses an invalid API key header name', () => {
    expect(parseEnv({ ...valid, API_KEY_HEADER: 'X-Avisa-Key' }).API_KEY_HEADER).toBe(
      'X-Avisa-Key',
    );
    expect(validationError({ ...valid, API_KEY_HEADER: 'X API Key' }).problems).toHaveLength(1);
  });

  it('accepts a 32-byte webhook secrets key and refuses anything else without echoing it', () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    expect(parseEnv({ ...valid, WEBHOOK_SECRETS_KEY: key }).WEBHOOK_SECRETS_KEY).toBe(key);

    const short = Buffer.alloc(16, 7).toString('base64');
    const error = validationError({ ...valid, WEBHOOK_SECRETS_KEY: short });
    expect(error.problems).toEqual([
      'WEBHOOK_SECRETS_KEY: must be 32 bytes in base64 (e.g. openssl rand -base64 32)',
    ]);
    expect(error.message).not.toContain(short);
    expect(validationError({ ...valid, WEBHOOK_SECRETS_KEY: 'not base64!' }).problems).toHaveLength(
      1,
    );
  });

  it('parses the webhook allowlist: host names, IP addresses and CIDR blocks', () => {
    expect(
      parseEnv({
        ...valid,
        WEBHOOK_ALLOWED_HOSTS: 'govpay.intranet.gov.st, 10.10.0.0/16,192.168.1.5',
      }).WEBHOOK_ALLOWED_HOSTS,
    ).toEqual(['govpay.intranet.gov.st', '10.10.0.0/16', '192.168.1.5']);
    expect(
      validationError({ ...valid, WEBHOOK_ALLOWED_HOSTS: 'https://govpay.gov.st' }).problems,
    ).toHaveLength(1);
    expect(
      validationError({ ...valid, WEBHOOK_ALLOWED_HOSTS: '10.0.0.0/33' }).problems,
    ).toHaveLength(1);
  });

  it('keeps the webhook settings within their ranges', () => {
    expect(() => parseEnv({ ...valid, WEBHOOK_MAX_ATTEMPTS: '0' })).toThrow();
    expect(() => parseEnv({ ...valid, WEBHOOK_TIMEOUT_SECONDS: '61' })).toThrow();
    expect(parseEnv({ ...valid, WEBHOOK_MAX_AGE_HOURS: '72' }).WEBHOOK_MAX_AGE_HOURS).toBe(72);
  });

  it('keeps the e-mail rate settings within their ranges', () => {
    expect(parseEnv({ ...valid, EMAIL_RATE_SAFETY_MARGIN: '1' }).EMAIL_RATE_SAFETY_MARGIN).toBe(1);
    expect(
      parseEnv({ ...valid, EMAIL_RATE_PRIORITY_RESERVE: '0' }).EMAIL_RATE_PRIORITY_RESERVE,
    ).toBe(0);
    expect(() => parseEnv({ ...valid, EMAIL_RATE_SAFETY_MARGIN: '0' })).toThrow();
    expect(() => parseEnv({ ...valid, EMAIL_RATE_SAFETY_MARGIN: '1.5' })).toThrow();
    expect(() => parseEnv({ ...valid, EMAIL_RATE_PRIORITY_RESERVE: '1' })).toThrow();
    expect(() => parseEnv({ ...valid, EMAIL_RATE_LIMIT_PER_HOUR: '100001' })).toThrow();
    expect(() => parseEnv({ ...valid, EMAIL_RATE_COOLDOWN_MINUTES: '0' })).toThrow();
  });

  it('refuses an hourly limit too low for the margin, naming the variable', () => {
    const error = validationError({ ...valid, EMAIL_RATE_LIMIT_PER_HOUR: '1' });

    expect(error.problems).toHaveLength(1);
    expect(error.problems[0]).toMatch(/^EMAIL_RATE_LIMIT_PER_HOUR: /);
  });

  describe('Avisa-Frontend login (ADR 0006)', () => {
    const login = {
      FRONTEND_URL: 'https://avisa.gov.st',
      AUTENTICA_CLIENT_SECRET: 'client-secret',
      SESSION_SECRET: 's'.repeat(32),
    };

    it('is optional, and has defaults when set', () => {
      expect(parseEnv(valid).FRONTEND_URL).toBeUndefined();
      const env = parseEnv({ ...valid, ...login });
      expect(env.SESSION_IDLE_MINUTES).toBe(30);
      expect(env.SESSION_ABSOLUTE_MINUTES).toBe(600);
      expect(env.AUTH_POST_LOGOUT_PATH).toBe('/sessao-terminada');
    });

    it('needs FRONTEND_URL, AUTENTICA_CLIENT_SECRET and SESSION_SECRET together', () => {
      const error = validationError({ ...valid, FRONTEND_URL: login.FRONTEND_URL });
      expect(error.problems).toEqual([
        'AUTENTICA_CLIENT_SECRET: is required with FRONTEND_URL (the Avisa-Frontend login)',
        'SESSION_SECRET: is required with FRONTEND_URL (the Avisa-Frontend login)',
      ]);
    });

    it('refuses a short session secret without echoing it', () => {
      const error = validationError({ ...valid, ...login, SESSION_SECRET: 'short-secret' });
      expect(error.message).not.toContain('short-secret');
    });

    it('requires https in production, except on loopback', () => {
      const production = { ...valid, ...login, NODE_ENV: 'production' };
      expect(
        validationError({ ...production, FRONTEND_URL: 'http://avisa.gov.st' }).problems,
      ).toEqual(['FRONTEND_URL: must be https in production']);
      expect(parseEnv({ ...production, FRONTEND_URL: 'http://localhost:3000' }).FRONTEND_URL).toBe(
        'http://localhost:3000',
      );
    });
  });

  describe('group recipients (T6.2)', () => {
    const groups = {
      AUTENTICA_ADMIN_CLIENT_ID: 'avisa-groups',
      AUTENTICA_ADMIN_CLIENT_SECRET: 'groups-secret',
    };

    it('is optional, and takes the client id and secret together', () => {
      expect(parseEnv(valid).AUTENTICA_ADMIN_CLIENT_ID).toBeUndefined();
      expect(parseEnv({ ...valid, ...groups }).AUTENTICA_ADMIN_CLIENT_ID).toBe('avisa-groups');
      expect(
        validationError({ ...valid, AUTENTICA_ADMIN_CLIENT_ID: 'avisa-groups' }).problems,
      ).toEqual([
        'AUTENTICA_ADMIN_CLIENT_SECRET: is required with AUTENTICA_ADMIN_CLIENT_ID (group recipients)',
      ]);
    });

    it("refuses Autentica's own admin client and Avisa's login client", () => {
      expect(
        validationError({ ...valid, ...groups, AUTENTICA_ADMIN_CLIENT_ID: 'iam-portal-admin' })
          .problems,
      ).toEqual([
        "AUTENTICA_ADMIN_CLIENT_ID: must be Avisa's own client, never Autentica's iam-portal-admin",
      ]);
      expect(
        validationError({ ...valid, ...groups, AUTENTICA_ADMIN_CLIENT_ID: 'avisa' }).problems,
      ).toEqual([
        'AUTENTICA_ADMIN_CLIENT_ID: must be a client of its own, not the login client AUTENTICA_CLIENT_ID',
      ]);
    });

    it('requires an https Admin API URL in production and keeps the settings in range', () => {
      expect(
        validationError({
          ...valid,
          ...groups,
          NODE_ENV: 'production',
          AUTENTICA_ADMIN_URL: 'http://keycloak.internal:8080',
        }).problems,
      ).toEqual(['AUTENTICA_ADMIN_URL: must be https in production']);
      expect(validationError({ ...valid, GROUP_CACHE_SECONDS: '3601' }).problems).toHaveLength(1);
      expect(validationError({ ...valid, GROUP_FANOUT_CHUNK_SIZE: '0' }).problems).toHaveLength(1);
      expect(
        validationError({ ...valid, AUTENTICA_INSTITUTION_ATTRIBUTE: 'has space' }).problems,
      ).toHaveLength(1);
    });
  });
});
