/**
 * The Unitel A2P simulator as an Express app. Local development and tests only.
 *
 * Provider endpoint (shapes in contract.ts):
 *   POST /smsa2pEmpresarial/send_sms   submit an SMS
 *
 * Admin endpoints (the simulator's own, not part of the contract):
 *   GET   /admin/behaviour     current behaviour
 *   PATCH /admin/behaviour     change any behaviour field (see behaviour.ts)
 *   GET   /admin/messages      messages accepted so far, in order (masked recipients, no text)
 *   POST  /admin/reset         restore the start-up behaviour and forget all messages
 *   GET   /health
 *
 * Every accepted request is kept as its own message, even with a SerialNo already seen,
 * so tests can count how many times Avisa really sent one. (Whether Unitel de-duplicates
 * on SerialNo is an open question: review.md, question 3.)
 *
 * The message text, the password and the token are never stored or logged, and
 * recipients are masked (99***45).
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { behaviourPatchSchema, behaviourSchema, type Behaviour } from './behaviour.js';
import {
  RESPONSE_CODES,
  RESPONSE_DESCRIPTIONS,
  SEND_PATH,
  sendRequestSchema,
  type ErrorResponse,
  type SendRequest,
  type SendResponse,
} from './contract.js';

export interface SimOptions {
  /** Behaviour at start-up, and the one /admin/reset restores. */
  behaviour: Behaviour;
  /** Clock in milliseconds; tests replace it. */
  now?: () => number;
  /** Writes one log line; defaults to JSON on stdout. */
  log?: (line: Record<string, unknown>) => void;
}

/** What /admin/messages shows of an accepted message. */
export interface StoredMessage {
  serialNo: string;
  clientId: string;
  /** Masked: 23***45. */
  msisdn: string;
  /** Characters in the text (never the text itself). */
  length: number;
  acceptedAt: string;
}

/** Keeps the first two and last two digits: +239 991 2345 -> 23***45. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length <= 4 ? '***' : `${digits.slice(0, 2)}***${digits.slice(-2)}`;
}

function errorBody(code: string, message: string): ErrorResponse {
  return { error: { code, message } };
}

function zodMessage(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join('.') || 'body'}: ${issue.message}`)
    .join('; ');
}

function answer(request: SendRequest, responseCode: number): SendResponse {
  const sms = request.OperationRequest.RequestBody.SMSA2P;
  return [
    {
      ResponseHeader: {
        ResponseCode: responseCode,
        ResponseDesc: RESPONSE_DESCRIPTIONS[responseCode] ?? 'Simulated response code',
      },
      ResponseBody: { Msisdn: Number(sms.Msisdn), SerialNo: Number(sms.SerialNo) },
    },
  ];
}

export function createSimApp(options: SimOptions): express.Express {
  const now = options.now ?? Date.now;
  const log =
    options.log ??
    ((line: Record<string, unknown>) => {
      process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), ...line })}\n`);
    });

  let behaviour: Behaviour = { ...options.behaviour };
  const messages: StoredMessage[] = [];

  function accept(request: SendRequest): StoredMessage {
    const sms = request.OperationRequest.RequestBody.SMSA2P;
    const message: StoredMessage = {
      serialNo: sms.SerialNo,
      clientId: sms.ClientID,
      msisdn: maskPhone(sms.Msisdn),
      length: sms.Txt.length,
      acceptedAt: new Date(now()).toISOString(),
    };
    messages.push(message);
    log({
      event: 'sms.accepted',
      serialNo: message.serialNo,
      clientId: message.clientId,
      msisdn: message.msisdn,
      sends: messages.filter((m) => m.serialNo === message.serialNo).length,
    });
    return message;
  }

  /** ok mode: the documented refusals, from the configured accounts and IPs. */
  function refusal(request: SendRequest): number | undefined {
    const header = request.OperationRequest.RequestHeader;
    const sms = request.OperationRequest.RequestBody.SMSA2P;
    if (
      behaviour.allowedIps !== null &&
      !behaviour.allowedIps.includes(header.RemoteHost.RemoteIP)
    ) {
      return RESPONSE_CODES.ipRejected;
    }
    if (behaviour.accounts !== null && behaviour.accounts[sms.ClientID] !== header.Token.TokenID) {
      return RESPONSE_CODES.tokenMismatch;
    }
    return undefined;
  }

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.post(SEND_PATH, (req, res) => {
    const parsed = sendRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(errorBody('INVALID_REQUEST', zodMessage(parsed.error)));
      return;
    }
    const request = parsed.data;
    const serialNo = request.OperationRequest.RequestBody.SMSA2P.SerialNo;

    switch (behaviour.sendMode) {
      case 'error':
        log({ event: 'sms.rejected', serialNo, status: behaviour.errorStatus });
        res
          .status(behaviour.errorStatus)
          .json(errorBody('SIMULATED_ERROR', 'The simulator is set to answer with an error.'));
        return;

      case 'code':
        log({ event: 'sms.refused', serialNo, responseCode: behaviour.responseCode });
        res.json(answer(request, behaviour.responseCode));
        return;

      case 'timeout': {
        if (behaviour.acceptOnTimeout) accept(request);
        log({ event: 'sms.timeout', serialNo, accepted: behaviour.acceptOnTimeout });
        // Never answer: hold the request, then drop the connection.
        const timer = setTimeout(() => {
          res.socket?.destroy();
        }, behaviour.timeoutMs);
        res.on('close', () => {
          clearTimeout(timer);
        });
        return;
      }

      case 'ok':
      case 'later': {
        const code = refusal(request);
        if (code !== undefined) {
          log({ event: 'sms.refused', serialNo, responseCode: code });
          res.json(answer(request, code));
          return;
        }
        accept(request);
        res.json(
          answer(
            request,
            behaviour.sendMode === 'later'
              ? RESPONSE_CODES.queuedForLater
              : RESPONSE_CODES.accepted,
          ),
        );
        return;
      }
    }
  });

  app.get('/admin/behaviour', (_req, res) => {
    res.json(behaviour);
  });

  app.patch('/admin/behaviour', (req, res) => {
    const patch = behaviourPatchSchema.safeParse(req.body);
    if (!patch.success) {
      res.status(400).json(errorBody('INVALID_REQUEST', zodMessage(patch.error)));
      return;
    }
    behaviour = behaviourSchema.parse({ ...behaviour, ...patch.data });
    log({ event: 'behaviour.changed', sendMode: behaviour.sendMode });
    res.json(behaviour);
  });

  app.get('/admin/messages', (_req, res) => {
    res.json(messages);
  });

  app.post('/admin/reset', (_req, res) => {
    behaviour = { ...options.behaviour };
    messages.length = 0;
    log({ event: 'reset' });
    res.json(behaviour);
  });

  app.use((_req, res) => {
    res.status(404).json(errorBody('NOT_FOUND', 'Unknown path.'));
  });

  // Malformed JSON and other errors: answer in the simulator's error shape, not HTML.
  // Express recognises an error handler by its four parameters, so _next must stay.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status =
      typeof error === 'object' && error !== null && 'status' in error ? Number(error.status) : 500;
    if (status === 413) {
      res.status(413).json(errorBody('INVALID_REQUEST', 'The request body is too large.'));
    } else if (status >= 400 && status < 500) {
      res.status(status).json(errorBody('INVALID_REQUEST', 'The request body is not valid JSON.'));
    } else {
      log({ event: 'error', message: error instanceof Error ? error.message : String(error) });
      res.status(500).json(errorBody('INTERNAL_ERROR', 'Unexpected simulator error.'));
    }
  });

  return app;
}
