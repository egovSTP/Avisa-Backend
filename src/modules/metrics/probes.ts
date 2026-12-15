/**
 * Provider probes for avisa_provider_up (T4.4): can the worker reach Unitel and the SMTP
 * server right now? Unitel has no status endpoint, so its probe opens a TCP connection to
 * its address (and completes the TLS handshake over https) and closes it: nothing is sent.
 * The SMTP probe is the worker's SMTP readiness check (connect, STARTTLS, log in), whose
 * result is already reused for a while.
 *
 * A result is reused for REUSE_MS, so scrapes from several Prometheus servers do not
 * multiply connections.
 */
import { connect as tcpConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type { ReadinessCheck } from '../health/service.js';
import type { ProviderProbe } from './registry.js';

export const REUSE_MS = 30_000;
export const CONNECT_TIMEOUT_MS = 5_000;

/** Opens and closes one connection to url's host and port (TLS for https). */
export function connectionCheck(url: string, timeoutMs = CONNECT_TIMEOUT_MS): () => Promise<void> {
  const target = new URL(url);
  const secure = target.protocol === 'https:';
  const port = Number(target.port || (secure ? 443 : 80));
  const host = target.hostname.replace(/^\[|\]$/g, '');
  return () =>
    new Promise<void>((resolve, reject) => {
      let socket: Socket;
      const done = (error?: Error) => {
        clearTimeout(timer);
        socket.destroy();
        if (error === undefined) resolve();
        else reject(error);
      };
      const timer = setTimeout(() => {
        done(new Error(`no connection to ${host}:${String(port)} within ${String(timeoutMs)} ms`));
      }, timeoutMs);
      if (secure) {
        socket = tlsConnect({ host, port, servername: host }, () => {
          done();
        });
      } else {
        socket = tcpConnect({ host, port }, () => {
          done();
        });
      }
      socket.once('error', (error) => {
        done(error);
      });
    });
}

/** Reuses a result for reuseMs; concurrent calls share one check. */
export function reused(
  check: () => Promise<void>,
  reuseMs = REUSE_MS,
  now: () => number = Date.now,
): () => Promise<void> {
  let last: { at: number; error: Error | undefined } | undefined;
  let running: Promise<void> | undefined;
  return async () => {
    if (last !== undefined && now() - last.at < reuseMs) {
      if (last.error !== undefined) {
        throw last.error;
      }
      return;
    }
    running ??= check()
      .then(
        () => {
          last = { at: now(), error: undefined };
        },
        (error: unknown) => {
          last = { at: now(), error: error instanceof Error ? error : new Error('probe failed') };
          throw error;
        },
      )
      .finally(() => {
        running = undefined;
      });
    return running;
  };
}

export function unitelProbe(baseUrl: string): ProviderProbe {
  return { provider: 'unitel', check: reused(connectionCheck(baseUrl)) };
}

export function smtpProbe(readiness: ReadinessCheck): ProviderProbe {
  return { provider: 'smtp', check: () => readiness.check() };
}
