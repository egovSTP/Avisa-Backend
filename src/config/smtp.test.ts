import { EnvValidationError } from './env.js';
import { credentialsFrom, parseSmtpConfig } from './smtp.js';

const valid = {
  SMTP_HOST: 'smtp.example.st',
  SMTP_USER: 'noreply@avisa.gov.st',
  SMTP_PASSWORD: 'secret-one',
};

function problems(raw: Record<string, string>, nodeEnv = 'development'): string[] {
  try {
    parseSmtpConfig(raw, nodeEnv);
  } catch (error) {
    if (error instanceof EnvValidationError) return [...error.problems];
    throw error;
  }
  return [];
}

describe('parseSmtpConfig', () => {
  it('is off without SMTP_HOST', () => {
    expect(parseSmtpConfig({}, 'production')).toBeNull();
    expect(parseSmtpConfig({ SMTP_HOST: ' ' }, 'production')).toBeNull();
  });

  it('defaults to port 587, the noreply sender and our Message-ID domain', () => {
    expect(parseSmtpConfig(valid, 'production')).toMatchObject({
      host: 'smtp.example.st',
      port: 587,
      defaultFrom: 'noreply@avisa.gov.st',
      messageIdDomain: 'avisa.gov.st',
      tlsAllowUntrusted: false,
      maxConnections: 2,
    });
  });

  it("needs the default sender's login, and never shows a value", () => {
    const found = problems({ SMTP_HOST: 'smtp.example.st', SMTP_PASSWORD: 'secret-one' });
    expect(found).toEqual(["SMTP_USER: is required (the default sender's login)"]);
    expect(found.join()).not.toContain('secret-one');
  });

  it('refuses an untrusted certificate in production only', () => {
    const untrusted = { ...valid, SMTP_TLS_ALLOW_UNTRUSTED: 'true' };
    expect(problems(untrusted, 'production')).toEqual([
      'SMTP_TLS_ALLOW_UNTRUSTED: must not be true in production',
    ]);
    expect(parseSmtpConfig(untrusted, 'development')?.tlsAllowUntrusted).toBe(true);
  });

  it('reports a CA file that does not exist', () => {
    expect(problems({ ...valid, SMTP_TLS_CA_FILE: 'no/such/ca.pem' })).toEqual([
      'SMTP_TLS_CA_FILE: no such file',
    ]);
  });

  it('reads each login from <REF>_USER and <REF>_PASSWORD', () => {
    const raw = { ...valid, SMTP_GOVPAY_USER: 'govpay@avisa.gov.st', SMTP_GOVPAY_PASSWORD: 'p2' };
    const config = parseSmtpConfig(raw, 'production');
    expect(config?.credentials('SMTP')).toEqual({
      user: 'noreply@avisa.gov.st',
      password: 'secret-one',
    });
    expect(config?.credentials('SMTP_GOVPAY')).toEqual({
      user: 'govpay@avisa.gov.st',
      password: 'p2',
    });
    expect(config?.credentials('SMTP_OTHER')).toBeNull();
    // Only names that look like variable prefixes.
    expect(credentialsFrom({ 'smtp-x_USER': 'u', 'smtp-x_PASSWORD': 'p' }, 'smtp-x')).toBeNull();
  });
});
