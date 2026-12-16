/**
 * What a portal's proxy and a State system do on the PDI, for the e2e suite: the PDI
 * application token, the person's Autentica token, plain requests and an SSE reader.
 * Tokens and keys never appear in an error message.
 */
import type { E2eConfig } from './config.js';

async function tokenFrom(url: string, form: Record<string, string>): Promise<string> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
  });
  if (!res.ok) {
    throw new Error(`token request to ${new URL(url).host} answered ${String(res.status)}`);
  }
  const body = (await res.json()) as { access_token?: unknown };
  if (typeof body.access_token !== 'string') throw new Error('no access_token in the answer');
  return body.access_token;
}

/** The test application's PDI token (client credentials). */
export function pdiAppToken(config: E2eConfig): Promise<string> {
  return tokenFrom(config.pdiTokenUrl, {
    grant_type: 'client_credentials',
    client_id: config.pdiConsumerKey,
    client_secret: config.pdiConsumerSecret,
  });
}

/**
 * The test person's token from the portal's Autentica client (password grant: the staging
 * portal client allows it for the test user; a real portal gets it at login).
 */
export function userToken(config: E2eConfig): Promise<string> {
  return tokenFrom(config.autenticaTokenUrl, {
    grant_type: 'password',
    client_id: config.portalClientId,
    client_secret: config.portalClientSecret,
    username: config.userUsername,
    password: config.userPassword,
    scope: 'openid',
  });
}

/** The token's sub, as Avisa takes it (the token is only read, Avisa verifies it). */
export function subjectOf(token: string): string {
  const [, payload = ''] = token.split('.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
    sub?: unknown;
  };
  if (typeof claims.sub !== 'string') throw new Error('the user token has no sub');
  return claims.sub;
}

export interface Caller {
  appToken: string;
  apiKey: string;
  /** Only for /me: the person's token. */
  userToken?: string;
}

export function pdiHeaders(caller: Caller, extra: Record<string, string> = {}): Headers {
  const headers = new Headers({
    Authorization: `Bearer ${caller.appToken}`,
    'X-API-Key': caller.apiKey,
    ...extra,
  });
  if (caller.userToken !== undefined) headers.set('X-User-Token', caller.userToken);
  return headers;
}

export async function pdiFetch(
  config: E2eConfig,
  caller: Caller,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Response> {
  const extra = { ...init.headers };
  if (init.body !== undefined) extra['Content-Type'] = 'application/json';
  return fetch(`${config.pdiBaseUrl}${path}`, {
    method: init.method ?? 'GET',
    headers: pdiHeaders(caller, extra),
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

export interface SseEvent {
  event: string;
  id: string | null;
  data: string;
  /** performance.now() when the event's last line arrived. */
  at: number;
}

/**
 * A text/event-stream response, read event by event. next(match, timeoutMs) waits for the
 * first event, from those not taken yet, that matches.
 */
export interface SseStream {
  status: number;
  headers: Headers;
  events: readonly SseEvent[];
  /** Heartbeat comments seen so far. */
  comments: number;
  next(match: (event: SseEvent) => boolean, timeoutMs: number): Promise<SseEvent>;
  close(): void;
}

export async function openStream(
  config: E2eConfig,
  caller: Caller,
  path: string,
): Promise<SseStream> {
  const controller = new AbortController();
  const res = await fetch(`${config.pdiBaseUrl}${path}`, {
    headers: pdiHeaders(caller, { Accept: 'text/event-stream' }),
    signal: controller.signal,
  });
  const events: SseEvent[] = [];
  const taken = new Set<SseEvent>();
  const waiters = new Set<() => void>();
  const wake = () => {
    for (const waiter of waiters) waiter();
  };
  let ended = false;
  const stream: SseStream = {
    status: res.status,
    headers: res.headers,
    events,
    comments: 0,
    next(match, timeoutMs) {
      return new Promise((resolve, reject) => {
        const check = () => {
          const found = events.find((event) => !taken.has(event) && match(event));
          if (found !== undefined) {
            taken.add(found);
            done();
            resolve(found);
          } else if (ended) {
            done();
            reject(new Error('the stream ended before the event came'));
          }
        };
        const timer = setTimeout(() => {
          done();
          reject(new Error(`no matching event within ${String(timeoutMs)} ms`));
        }, timeoutMs);
        const done = () => {
          clearTimeout(timer);
          waiters.delete(check);
        };
        waiters.add(check);
        check();
      });
    },
    close() {
      controller.abort();
    },
  };
  if (res.body === null || !res.ok) {
    ended = true;
    return stream;
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  void (async () => {
    let buffer = '';
    let current: { event: string; id: string | null; data: string[] } = {
      event: 'message',
      id: null,
      data: [],
    };
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        let newline: number;
        while ((newline = buffer.search(/\r\n|\r|\n/)) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + (buffer.startsWith('\r\n', newline) ? 2 : 1));
          if (line === '') {
            if (current.data.length > 0) {
              events.push({
                event: current.event,
                id: current.id,
                data: current.data.join('\n'),
                at: performance.now(),
              });
              wake();
            }
            current = { event: 'message', id: null, data: [] };
          } else if (line.startsWith(':')) {
            stream.comments += 1;
          } else {
            const colon = line.indexOf(':');
            const field = colon < 0 ? line : line.slice(0, colon);
            const raw = colon < 0 ? '' : line.slice(colon + 1);
            const text = raw.startsWith(' ') ? raw.slice(1) : raw;
            if (field === 'event') current.event = text;
            else if (field === 'id') current.id = text;
            else if (field === 'data') current.data.push(text);
          }
        }
      }
    } catch {
      // Aborted by close(), or the connection dropped: either way the stream has ended.
    } finally {
      ended = true;
      wake();
    }
  })();
  return stream;
}
