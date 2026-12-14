/**
 * Typed client for the Unitel A2P SMS API (docs/providers/unitel/a2p-api.md).
 *
 * Unitel has one endpoint, POST {base}/send_sms, and no status query or delivery report
 * (review.md, gap 1). Credentials travel in the JSON body; the field names are spelled as
 * Unitel spells them (Autorization).
 *
 * The client makes exactly one HTTP request per call: no retries (the queue retries), and
 * no logging (the body holds the password, the token, the number and the text). It never
 * throws for a network problem. It returns either Unitel's answer, or "no answer" with
 * whether the request had been fully sent, because a request that never left can be
 * retried safely, while one that did may already have been sent as an SMS.
 *
 * Timeouts: connectTimeoutMs for the TCP (and TLS) connection, timeoutMs for the whole
 * call. A keep-alive agent reuses connections between calls.
 */
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { z } from 'zod';
import type { UnitelCredentials } from '../../config/unitel.js';

export const SEND_SMS_PATH = '/send_sms';

/** ResponseCode of an accepted SMS. */
export const UNITEL_ACCEPTED = 1;

/** Answers larger than this are not read: Unitel's are a few hundred bytes. */
const MAX_ANSWER_BYTES = 64 * 1024;

/** Idle keep-alive connections are closed after this, before the server closes them. */
const IDLE_SOCKET_MS = 4_000;

/** The request body, as Unitel names its fields. Every value is sent as a string. */
export interface SendSmsRequestBody {
  OperationRequest: {
    RequestHeader: {
      User: { UserID: string };
      RemoteHost: { RemoteIP: string };
      Autorization: { UserName: string; CanalCode: string; RolesName: string; Password: string };
      Token: { TokenID: string };
    };
    RequestBody: {
      SMSA2P: { SerialNo: string; Msisdn: string; Txt: string; ClientID: string };
    };
  };
}

export interface SendSmsInput {
  /** The Unitel account (one per Sender ID). */
  clientId: string;
  token: string;
  /** Avisa's reference for the message, echoed back by Unitel. Digits. */
  serialNo: string;
  /** Country code and number, digits only: 2399912345. */
  msisdn: string;
  text: string;
}

/** Unitel's answer body, read leniently (codes and ids may come as numbers or strings). */
export interface UnitelReply {
  responseCode: number;
  responseDesc: string | null;
  msisdn: string | null;
  serialNo: string | null;
}

export type UnitelCallResult =
  /** Unitel answered. reply is null when the body is not the documented shape. */
  | { kind: 'answer'; httpStatus: number; reply: UnitelReply | null }
  /**
   * No (complete) answer. sent: the whole request had been written to the connection, so
   * Unitel may have taken it.
   */
  | {
      kind: 'no-answer';
      sent: boolean;
      reason: 'connect-timeout' | 'timeout' | 'aborted' | 'connection';
      /** The Node error code (ECONNREFUSED, ECONNRESET, ENOTFOUND, ...), if any. */
      code?: string;
    };

export interface UnitelClientOptions {
  baseUrl: string;
  credentials: UnitelCredentials;
  connectTimeoutMs: number;
  timeoutMs: number;
  /** Tests only: replaces DNS resolution (e.g. one that never answers). */
  lookup?: LookupFunction;
}

export interface UnitelClient {
  sendSms(input: SendSmsInput, options?: { signal?: AbortSignal }): Promise<UnitelCallResult>;
  /** Closes the keep-alive connections. */
  close(): void;
}

export function sendSmsRequestBody(
  credentials: UnitelCredentials,
  input: SendSmsInput,
): SendSmsRequestBody {
  return {
    OperationRequest: {
      RequestHeader: {
        User: { UserID: credentials.userId },
        RemoteHost: { RemoteIP: credentials.remoteIp },
        Autorization: {
          UserName: credentials.userName,
          CanalCode: credentials.canalCode,
          RolesName: credentials.rolesName,
          Password: credentials.password,
        },
        Token: { TokenID: input.token },
      },
      RequestBody: {
        SMSA2P: {
          SerialNo: input.serialNo,
          Msisdn: input.msisdn,
          Txt: input.text,
          ClientID: input.clientId,
        },
      },
    },
  };
}

const integer = z.union([
  z.number().int(),
  z
    .string()
    .trim()
    .regex(/^-?\d+$/)
    .transform(Number),
]);
const id = z
  .union([z.string(), z.number()])
  .transform(String)
  .nullish()
  .transform((value) => value ?? null);

const replySchema = z
  .object({
    ResponseHeader: z.object({
      ResponseCode: integer,
      ResponseDesc: z
        .string()
        .nullish()
        .transform((value) => value ?? null),
    }),
    ResponseBody: z.object({ Msisdn: id, SerialNo: id }).partial().nullish(),
  })
  .transform((reply): UnitelReply => ({
    responseCode: reply.ResponseHeader.ResponseCode,
    responseDesc: reply.ResponseHeader.ResponseDesc,
    msisdn: reply.ResponseBody?.Msisdn ?? null,
    serialNo: reply.ResponseBody?.SerialNo ?? null,
  }));

/** Documented as an array of one object; a bare object is accepted too. */
const answerSchema = z
  .union([z.tuple([replySchema], replySchema), replySchema])
  .transform((answer): UnitelReply => (Array.isArray(answer) ? answer[0] : answer));

/** Unitel's answer body, or null if it is not JSON in the documented shape. */
export function parseReply(body: string): UnitelReply | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  const result = answerSchema.safeParse(json);
  return result.success ? result.data : null;
}

export function createUnitelClient(options: UnitelClientOptions): UnitelClient {
  const url = new URL(`${options.baseUrl.replace(/\/+$/, '')}${SEND_SMS_PATH}`);
  const secure = url.protocol === 'https:';
  const transport = secure ? https : http;
  const agent = new transport.Agent({ keepAlive: true, timeout: IDLE_SOCKET_MS });

  function sendSms(
    input: SendSmsInput,
    callOptions: { signal?: AbortSignal } = {},
  ): Promise<UnitelCallResult> {
    const payload = Buffer.from(
      JSON.stringify(sendSmsRequestBody(options.credentials, input)),
      'utf8',
    );

    return new Promise((resolve) => {
      const { signal } = callOptions;
      let settled = false;
      let requestSent = false;
      let connectTimer: NodeJS.Timeout | undefined;

      const req = transport.request(url, {
        method: 'POST',
        agent,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          accept: 'application/json',
          'content-length': String(payload.length),
        },
        ...(options.lookup === undefined ? {} : { lookup: options.lookup }),
      });

      function settle(result: UnitelCallResult): void {
        if (settled) return;
        settled = true;
        clearTimeout(totalTimer);
        clearTimeout(connectTimer);
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      }

      function noAnswer(
        reason: Extract<UnitelCallResult, { kind: 'no-answer' }>['reason'],
        code?: string,
      ): void {
        if (settled) return;
        settle({
          kind: 'no-answer',
          sent: requestSent,
          reason,
          ...(code === undefined ? {} : { code }),
        });
        req.destroy();
      }

      function onAbort(): void {
        noAnswer('aborted');
      }

      const totalTimer = setTimeout(() => {
        noAnswer('timeout');
      }, options.timeoutMs);

      if (signal?.aborted === true) {
        noAnswer('aborted');
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      req.on('socket', (socket) => {
        // A reused keep-alive connection is already open.
        if (!socket.connecting) return;
        connectTimer = setTimeout(() => {
          noAnswer('connect-timeout');
        }, options.connectTimeoutMs);
        socket.once(secure ? 'secureConnect' : 'connect', () => {
          clearTimeout(connectTimer);
        });
      });

      // The whole request has been handed to the connection: from here on Unitel may
      // have it, and a missing answer is ambiguous.
      req.on('finish', () => {
        requestSent = true;
      });

      req.on('response', (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size <= MAX_ANSWER_BYTES) chunks.push(chunk);
        });
        res.on('end', () => {
          const body = size <= MAX_ANSWER_BYTES ? Buffer.concat(chunks).toString('utf8') : '';
          settle({
            kind: 'answer',
            httpStatus: res.statusCode ?? 0,
            reply: parseReply(body),
          });
        });
        res.on('error', (error: NodeJS.ErrnoException) => {
          noAnswer('connection', error.code);
        });
        res.on('aborted', () => {
          noAnswer('connection', 'ECONNRESET');
        });
      });

      req.on('error', (error: NodeJS.ErrnoException) => {
        noAnswer('connection', error.code);
      });

      req.end(payload);
    });
  }

  return {
    sendSms,
    close: () => {
      agent.destroy();
    },
  };
}
