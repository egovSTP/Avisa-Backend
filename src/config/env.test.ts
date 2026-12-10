import { EnvValidationError, parseEnv } from './env.js';

const valid = {
  DATABASE_URL: 'postgresql://avisa:secret-password@localhost:5432/avisa',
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
    const error = validationError({ DATABASE_URL: '  ' });

    expect(error.problems).toEqual(['DATABASE_URL: is required but missing']);
  });

  it('lists every problem at once', () => {
    const error = validationError({ PORT: 'abc', NODE_ENV: 'staging' });

    expect(error.problems).toEqual(
      expect.arrayContaining([
        'DATABASE_URL: is required but missing',
        'PORT: must be a whole number between 1 and 65535',
        'NODE_ENV: must be one of: development, test, production',
      ]),
    );
    expect(error.problems).toHaveLength(3);
  });

  it('never echoes the values it rejects', () => {
    const error = validationError({ DATABASE_URL: 'mysql://root:hunter2@db/avisa' });

    expect(error.problems).toEqual([
      'DATABASE_URL: must be a PostgreSQL connection URL (postgresql://...)',
    ]);
    expect(error.message).not.toContain('hunter2');
  });

  it('applies defaults to optional variables', () => {
    expect(parseEnv(valid)).toEqual({
      NODE_ENV: 'development',
      PORT: 3000,
      LOG_LEVEL: 'info',
      DATABASE_URL: valid.DATABASE_URL,
    });
  });

  it('coerces PORT and keeps explicit values', () => {
    const env = parseEnv({ ...valid, NODE_ENV: 'production', PORT: '8080', LOG_LEVEL: 'debug' });

    expect(env).toMatchObject({ NODE_ENV: 'production', PORT: 8080, LOG_LEVEL: 'debug' });
  });
});
