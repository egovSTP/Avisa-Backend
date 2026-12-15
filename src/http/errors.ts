/**
 * Errors the application throws on purpose. The error handler turns each into an
 * RFC 9457 problem+json response (problem.ts). Titles and details are shown to people,
 * so they are in Portuguese (pt-PT); the class names and codes are English.
 *
 * Throw a subclass, never AppError itself. Anything that is not an AppError becomes a
 * 500 whose details are not shown in production.
 */

/** One invalid field of a request. pointer is a JSON Pointer (RFC 6901) into location. */
export interface FieldError {
  location?: 'params' | 'query' | 'body' | 'header';
  pointer: string;
  detail: string;
}

export interface AppErrorOptions {
  cause?: unknown;
  /** Extra members of the problem object, e.g. { checks } for readiness. */
  extensions?: Record<string, unknown>;
  /** Response headers sent with the problem, e.g. Retry-After on a 429. */
  headers?: Record<string, string>;
}

export abstract class AppError extends Error {
  /** HTTP status code. */
  abstract readonly status: number;
  /** Stable machine-readable code; the problem type is urn:avisa:problem:<code>. */
  abstract readonly code: string;
  /** Short, human-readable summary of the problem type, in pt-PT. */
  abstract readonly title: string;
  /** Explanation of this occurrence, in pt-PT; shown to the caller. */
  readonly detail: string | undefined;
  readonly extensions: Record<string, unknown>;
  readonly headers: Readonly<Record<string, string>>;

  constructor(detail?: string, options: AppErrorOptions = {}) {
    super(detail, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.detail = detail;
    this.extensions = options.extensions ?? {};
    this.headers = options.headers ?? {};
  }

  get type(): string {
    return `urn:avisa:problem:${this.code}`;
  }
}

export class BadRequestError extends AppError {
  override readonly status = 400;
  override readonly code = 'bad-request';
  override readonly title = 'Pedido inválido';
}

export class ValidationError extends AppError {
  override readonly status = 400;
  override readonly code = 'validation-error';
  override readonly title = 'Os dados do pedido não são válidos';
  readonly errors: readonly FieldError[];

  constructor(
    errors: readonly FieldError[],
    detail = 'Corrija os campos indicados e repita o pedido.',
  ) {
    super(detail);
    this.errors = errors;
  }
}

export class UnauthorizedError extends AppError {
  override readonly status = 401;
  override readonly code = 'unauthorized';
  override readonly title = 'Autenticação necessária';
}

export class ForbiddenError extends AppError {
  override readonly status = 403;
  override readonly code = 'forbidden';
  override readonly title = 'Acesso negado';
}

export class NotFoundError extends AppError {
  override readonly status = 404;
  override readonly code = 'not-found';
  override readonly title = 'Recurso não encontrado';
}

export class ConflictError extends AppError {
  override readonly status = 409;
  override readonly code = 'conflict';
  override readonly title = 'Conflito com o estado atual';
}

export class NotAcceptableError extends AppError {
  override readonly status = 406;
  override readonly code = 'not-acceptable';
  override readonly title = 'Formato de resposta não disponível';
}

export class PayloadTooLargeError extends AppError {
  override readonly status = 413;
  override readonly code = 'payload-too-large';
  override readonly title = 'Pedido demasiado grande';
}

export class UnsupportedMediaTypeError extends AppError {
  override readonly status = 415;
  override readonly code = 'unsupported-media-type';
  override readonly title = 'Formato do pedido não suportado';
}

export class TooManyRequestsError extends AppError {
  override readonly status = 429;
  override readonly code = 'too-many-requests';
  override readonly title = 'Demasiados pedidos';
}

export class InternalError extends AppError {
  override readonly status = 500;
  override readonly code = 'internal-error';
  override readonly title = 'Erro interno';
}

export class ServiceUnavailableError extends AppError {
  override readonly status = 503;
  override readonly code = 'service-unavailable';
  override readonly title = 'Serviço indisponível';
}
