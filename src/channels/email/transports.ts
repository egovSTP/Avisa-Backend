/**
 * One pooled Nodemailer transport per SMTP login (credential reference), made on first
 * use and kept for the life of the worker (T3.1).
 *
 * Every transport speaks to the configured host on the configured port (587) and
 * requires STARTTLS: secure: false (no implicit TLS) with requireTLS: true, so a server
 * that does not offer STARTTLS, or whose certificate is not trusted, gets no message and
 * no password. TLS 1.2 at least.
 */
import { isIP } from 'node:net';
import nodemailer, { type Transporter } from 'nodemailer';
import type SMTPPool from 'nodemailer/lib/smtp-pool/index.js';
import type { SmtpConfig } from '../../config/smtp.js';

export type SmtpTransport = Transporter<SMTPPool.SentMessageInfo, SMTPPool.Options>;

export interface SmtpTransports {
  /** The transport for this login; null when its credentials are not configured. */
  get(credentialRef: string): SmtpTransport | null;
  /** Connects, upgrades to TLS and logs in. Rejects with Nodemailer's error otherwise. */
  verify(credentialRef: string): Promise<void>;
  /** The logins with a transport so far. */
  refs(): string[];
  close(): void;
}

export function transportOptions(config: SmtpConfig, auth: { user: string; pass: string }) {
  return {
    pool: true as const,
    host: config.host,
    port: config.port,
    secure: false,
    requireTLS: true,
    auth,
    maxConnections: config.maxConnections,
    connectionTimeout: config.connectTimeoutMs,
    greetingTimeout: config.connectTimeoutMs,
    socketTimeout: config.timeoutMs,
    tls: {
      minVersion: 'TLSv1.2' as const,
      // SNI and the certificate check name; Node refuses an IP address here.
      ...(isIP(config.host) === 0 ? { servername: config.host } : {}),
      rejectUnauthorized: !config.tlsAllowUntrusted,
      ...(config.tlsCa === undefined ? {} : { ca: config.tlsCa }),
    },
    logger: false,
    debug: false,
  };
}

export function smtpTransports(config: SmtpConfig): SmtpTransports {
  const transports = new Map<string, SmtpTransport>();

  function get(ref: string): SmtpTransport | null {
    const existing = transports.get(ref);
    if (existing !== undefined) return existing;
    const credentials = config.credentials(ref);
    if (credentials === null) return null;
    const transport = nodemailer.createTransport(
      transportOptions(config, { user: credentials.user, pass: credentials.password }),
    );
    transports.set(ref, transport);
    return transport;
  }

  return {
    get,
    async verify(ref) {
      const transport = get(ref);
      if (transport === null) throw new Error(`no SMTP credentials for ${ref}`);
      await transport.verify();
    },
    refs: () => [...transports.keys()],
    close() {
      for (const transport of transports.values()) transport.close();
      transports.clear();
    },
  };
}
