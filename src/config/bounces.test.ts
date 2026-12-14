import { parseBounceConfig } from './bounces.js';
import { EnvValidationError } from './env.js';

const valid = {
  BOUNCE_IMAP_HOST: 'imap.example.st',
  BOUNCE_IMAP_USER: 'bounces@avisa.gov.st',
  BOUNCE_IMAP_PASSWORD: 'secret-imap',
};

function problems(raw: Record<string, string>, nodeEnv = 'development'): string[] {
  try {
    parseBounceConfig(raw, nodeEnv);
  } catch (error) {
    if (error instanceof EnvValidationError) return [...error.problems];
    throw error;
  }
  return [];
}

describe('parseBounceConfig', () => {
  it('is off without BOUNCE_IMAP_HOST', () => {
    expect(parseBounceConfig({}, 'production')).toBeNull();
    expect(parseBounceConfig({ BOUNCE_IMAP_HOST: ' ' }, 'production')).toBeNull();
  });

  it('defaults to IMAPS, INBOX, two folders, every 5 minutes, 3 hard bounces in 30 days', () => {
    expect(parseBounceConfig(valid, 'production')).toEqual({
      host: 'imap.example.st',
      port: 993,
      user: 'bounces@avisa.gov.st',
      password: 'secret-imap',
      mailbox: 'INBOX',
      processedFolder: 'Processados',
      ignoredFolder: 'Ignorados',
      pollIntervalSeconds: 300,
      batchSize: 200,
      suppressAfter: 3,
      windowDays: 30,
      tlsAllowUntrusted: false,
      connectTimeoutMs: 10_000,
    });
  });

  it('needs the login, and never shows a value', () => {
    const found = problems({
      BOUNCE_IMAP_HOST: 'imap.example.st',
      BOUNCE_IMAP_PASSWORD: 'secret-imap',
    });
    expect(found).toEqual(['BOUNCE_IMAP_USER: is required']);
    expect(found.join()).not.toContain('secret-imap');
  });

  it('refuses untrusted certificates in production, and folders that are the same', () => {
    expect(problems({ ...valid, BOUNCE_IMAP_TLS_ALLOW_UNTRUSTED: 'true' }, 'production')).toEqual([
      'BOUNCE_IMAP_TLS_ALLOW_UNTRUSTED: must not be true in production',
    ]);
    expect(problems({ ...valid, BOUNCE_IMAP_PROCESSED_FOLDER: 'INBOX' })).toEqual([
      'BOUNCE_IMAP_*: the mailbox and the two folders must all be different',
    ]);
    expect(problems({ ...valid, BOUNCE_POLL_INTERVAL_SECONDS: '5' })).toEqual([
      'BOUNCE_POLL_INTERVAL_SECONDS: must be a whole number between 30 and 86400',
    ]);
  });
});
