/**
 * One webhook HTTP call (T1.6): a POST to an address the URL guard already checked.
 *
 * node:http(s) with a lookup that returns that address, so the name is never resolved
 * again (DNS rebinding); TLS still verifies the certificate against the URL's host name.
 * Redirects are not followed: a 3xx is an answer like any other non-2xx. The response
 * body is read up to a small limit and thrown away; it is never stored or logged.
 */
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import type { WebhookTarget } from './url-guard.js';

const MAX_RESPONSE_BYTES = 64 * 1024;

export interface WebhookRequest {
  target: WebhookTarget;
  headers: Readonly<Record<string, string>>;
  body: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type WebhookResponse =
  | { kind: 'answered'; status: number }
  /** No HTTP answer: TIMEOUT, CONNECTION_REFUSED, TLS_ERROR, NETWORK_ERROR. */
  | { kind: 'no-answer'; error: string };

export type WebhookSender = (request: WebhookRequest) => Promise<WebhookResponse>;

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown }).code;
  if (code === 'ECONNREFUSED') return 'CONNECTION_REFUSED';
  if (code === 'ETIMEDOUT' || code === 'ABORT_ERR') return 'TIMEOUT';
  if (typeof code === 'string' && (code.startsWith('ERR_TLS') || code.includes('CERT'))) {
    return 'TLS_ERROR';
  }
  return 'NETWORK_ERROR';
}

export const httpWebhookSender: WebhookSender = (request) =>
  new Promise((resolve) => {
    const { target } = request;
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all === true) {
        callback(null, [{ address: target.address, family: target.family }]);
      } else {
        callback(null, target.address, target.family);
      }
    };
    const client = target.url.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (response: WebhookResponse): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(response);
    };

    const req = client.request(
      target.url,
      {
        method: 'POST',
        lookup,
        headers: {
          ...request.headers,
          'Content-Length': String(Buffer.byteLength(request.body)),
        },
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      },
      (res) => {
        // The status is the answer; the body is drained (up to a limit) and dropped.
        finish({ kind: 'answered', status: res.statusCode ?? 0 });
        let received = 0;
        res.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > MAX_RESPONSE_BYTES) res.destroy();
        });
        res.on('error', () => undefined);
      },
    );
    // One deadline for the whole call: connecting, sending and the answer's headers.
    const timer = setTimeout(() => {
      finish({ kind: 'no-answer', error: 'TIMEOUT' });
      req.destroy();
    }, request.timeoutMs);
    // The worker keeps going on its own clock; an idle socket must not hold it open.
    timer.unref();
    req.on('error', (error) => {
      finish({ kind: 'no-answer', error: errorCode(error) });
    });
    req.end(request.body);
  });
