import type { SmtpConfig } from '../../config/smtp.js';
import { transportOptions } from './transports.js';

const config = (host: string): SmtpConfig => ({
  host,
  port: 587,
  defaultFrom: 'noreply@avisa.gov.st',
  messageIdDomain: 'avisa.gov.st',
  returnPath: 'bounces@avisa.gov.st',
  tlsAllowUntrusted: false,
  maxConnections: 2,
  connectTimeoutMs: 10_000,
  timeoutMs: 30_000,
  credentials: () => null,
});

describe('transportOptions', () => {
  it('requires STARTTLS on 587, TLS 1.2 or later, and a trusted certificate', () => {
    expect(transportOptions(config('smtp.example.st'), { user: 'u', pass: 'p' })).toMatchObject({
      pool: true,
      port: 587,
      secure: false,
      requireTLS: true,
      tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true, servername: 'smtp.example.st' },
    });
  });

  it('sends no TLS server name for an IP address, which Node refuses', () => {
    const options = transportOptions(config('10.0.0.25'), { user: 'u', pass: 'p' });
    expect(options.tls).not.toHaveProperty('servername');
  });
});
