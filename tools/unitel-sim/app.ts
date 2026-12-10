/**
 * The Unitel A2P simulator as an Express app. Local development and tests only.
 *
 * Provider endpoints (shapes in contract.ts):
 *   POST /send                 submit an SMS
 *   GET  /status/:messageId    delivery status of a message
 *
 * Admin endpoints (the simulator's own, not part of the contract):
 *   GET   /admin/behaviour     current behaviour
 *   PATCH /admin/behaviour     change any behaviour field (see behaviour.ts)
 *   GET   /admin/messages      messages accepted so far (masked recipients, no text)
 *   POST  /admin/reset         restore the start-up behaviour and forget all messages
 *   GET   /health
 *
 * The message text is never stored or logged, and recipients are masked (99***45).
 */
import { randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { behaviourPatchSchema, behaviourSchema, type Behaviour } from './behaviour.js';
import {
  SEND_PATH,
  STATUS_PATH,
  sendRequestSchema,
  type ErrorResponse,
  type SendResponse,
  type StatusResponse,
} from './contract.js';

export interface SimOptions {
  /** Behaviour at start-up, and the one /admin/reset restores. */
  behaviour: Behaviour;
  /** Clock in milliseconds; tests replace it. */
  now?: () => number;
  /** Writes one log line; defaults to JSON on stdout. */
  log?: (line: Record<string, unknown>) => void;
}

interface StoredMessage {
  messageId: string;
  from: string;
  toMasked: string;
  acceptedAt: number;
  /** Fixed when the message is accepted, so later behaviour changes do not affect it. */
  outcome: Behaviour['outcome'];
  deliveryDelayMs: number;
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

export function createSimApp(options: SimOptions): express.Express {
  const now = options.now ?? Date.now;
  const log =
    options.log ??
    ((line: Record<string, unknown>) => {
      process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), ...line })}\n`);
    });

  let behaviour: Behaviour = { ...options.behaviour };
  const messages = new Map<string, StoredMessage>();

  function accept(from: string, to: string): StoredMessage {
    const message: StoredMessage = {
      messageId: `sim-${randomUUID()}`,
      from,
      toMasked: maskPhone(to),
      acceptedAt: now(),
      outcome: behaviour.outcome,
      deliveryDelayMs: behaviour.deliveryDelayMs,
    };
    messages.set(message.messageId, message);
    log({
      event: 'sms.accepted',
      messageId: message.messageId,
      from,
      to: message.toMasked,
      outcome: message.outcome,
      deliveryDelayMs: message.deliveryDelayMs,
    });
    return message;
  }

  function statusOf(message: StoredMessage): StatusResponse {
    const reportAt = message.acceptedAt + message.deliveryDelayMs;
    if (message.outcome === 'none' || now() < reportAt) {
      return {
        messageId: message.messageId,
        status: 'accepted',
        updatedAt: new Date(message.acceptedAt).toISOString(),
      };
    }
    return {
      messageId: message.messageId,
      status: message.outcome,
      updatedAt: new Date(reportAt).toISOString(),
      ...(message.outcome === 'failed' ? { reason: 'SIMULATED_FAILURE' } : {}),
    };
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
    const { from, to } = parsed.data;

    if (behaviour.sendMode === 'error') {
      log({ event: 'sms.rejected', reason: 'simulated error', status: behaviour.errorStatus });
      res
        .status(behaviour.errorStatus)
        .json(errorBody('SIMULATED_ERROR', 'The simulator is set to answer with an error.'));
      return;
    }

    if (behaviour.sendMode === 'timeout') {
      const message = behaviour.acceptOnTimeout ? accept(from, to) : undefined;
      log({
        event: 'sms.timeout',
        messageId: message?.messageId,
        timeoutMs: behaviour.timeoutMs,
      });
      // Never answer: hold the request, then drop the connection.
      const timer = setTimeout(() => {
        res.socket?.destroy();
      }, behaviour.timeoutMs);
      res.on('close', () => {
        clearTimeout(timer);
      });
      return;
    }

    const body: SendResponse = { messageId: accept(from, to).messageId };
    res.json(body);
  });

  app.get(STATUS_PATH, (req: Request<{ messageId: string }>, res) => {
    const message = messages.get(req.params.messageId);
    if (message === undefined) {
      res.status(404).json(errorBody('NOT_FOUND', 'No message with this messageId.'));
      return;
    }
    res.json(statusOf(message));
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
    log({ event: 'behaviour.changed', behaviour });
    res.json(behaviour);
  });

  app.get('/admin/messages', (_req, res) => {
    res.json(
      [...messages.values()].map((message) => ({
        ...statusOf(message),
        from: message.from,
        to: message.toMasked,
      })),
    );
  });

  app.post('/admin/reset', (_req, res) => {
    behaviour = { ...options.behaviour };
    messages.clear();
    log({ event: 'reset', behaviour });
    res.json(behaviour);
  });

  app.use((_req, res) => {
    res.status(404).json(errorBody('NOT_FOUND', 'Unknown path.'));
  });

  // Malformed JSON and other errors: answer in the contract's error shape, not HTML.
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
