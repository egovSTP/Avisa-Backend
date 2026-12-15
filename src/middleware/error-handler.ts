/**
 * The last two middlewares: unknown routes become 404, and every error becomes an
 * RFC 9457 problem+json response.
 *
 * - AppError: its own status, title and detail, and its headers (Retry-After).
 * - A ZodError that escaped a handler: 400 with the failing fields.
 * - Body parser errors: invalid JSON 400, too large 413, unsupported encoding 415.
 * - Anything else: 500, logged with its stack. The stack is in the response only
 *   outside production.
 */
import type { ErrorRequestHandler, Request, RequestHandler } from 'express';
import { z } from 'zod';
import type { Env } from '../config/env.js';
import {
  AppError,
  BadRequestError,
  InternalError,
  NotFoundError,
  PayloadTooLargeError,
  UnsupportedMediaTypeError,
  ValidationError,
} from '../http/errors.js';
import { problemFromAppError, sendProblem, toFieldErrors, type Problem } from '../http/problem.js';
import type { Logger } from '../logging/logger.js';

export function notFound(): RequestHandler {
  return (req, _res, next) => {
    next(new NotFoundError(`Não existe nenhum recurso em ${req.method} ${req.path}.`));
  };
}

/** Errors raised by express.json() carry a type and an HTTP status. */
function fromBodyParser(error: unknown, bodyLimit: string): AppError | undefined {
  if (typeof error !== 'object' || error === null || !('type' in error)) return undefined;
  switch (error.type) {
    case 'entity.parse.failed':
      return new BadRequestError('O corpo do pedido não é JSON válido.', { cause: error });
    case 'entity.too.large':
      return new PayloadTooLargeError(`O corpo do pedido excede o limite de ${bodyLimit}.`, {
        cause: error,
      });
    case 'encoding.unsupported':
    case 'charset.unsupported':
      return new UnsupportedMediaTypeError('A codificação do corpo do pedido não é suportada.', {
        cause: error,
      });
    default:
      return undefined;
  }
}

function toAppError(error: unknown, bodyLimit: string): AppError | undefined {
  if (error instanceof AppError) return error;
  if (error instanceof z.core.$ZodError) return new ValidationError(toFieldErrors(error));
  return fromBodyParser(error, bodyLimit);
}

export interface ErrorHandlerOptions {
  logger: Logger;
  nodeEnv: Env['NODE_ENV'];
  bodyLimit: string;
}

export function errorHandler(options: ErrorHandlerOptions): ErrorRequestHandler {
  const { logger, nodeEnv, bodyLimit } = options;

  return (error: unknown, req: Request, res, next) => {
    if (res.headersSent) {
      // Too late for a problem response: let Express close the connection.
      next(error);
      return;
    }

    const requestId = res.locals.requestId;
    const known = toAppError(error, bodyLimit);
    let problem: Problem;

    if (known !== undefined) {
      // Raised on purpose: the status says it all, no stack needed.
      logger.log(known.status >= 500 ? 'warn' : 'info', 'request rejected', {
        status: known.status,
        code: known.code,
        ...(known instanceof ValidationError ? { fields: known.errors.map((e) => e.pointer) } : {}),
      });
      problem = problemFromAppError(known, req.path, requestId);
      res.set(known.headers);
    } else {
      logger.error('request failed', { error });
      problem = problemFromAppError(
        new InternalError(
          'Ocorreu um erro inesperado. Indique o identificador do pedido (requestId) ao contactar o suporte.',
        ),
        req.path,
        requestId,
      );
      if (nodeEnv !== 'production' && error instanceof Error) {
        problem.debug = { message: error.message, stack: error.stack };
      }
    }

    sendProblem(res, problem);
  };
}
