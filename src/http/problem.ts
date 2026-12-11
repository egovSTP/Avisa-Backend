/**
 * RFC 9457 problem details: the body of every error response, sent as
 * application/problem+json.
 */
import type { Response } from 'express';
import type { z as zod } from 'zod';
import { ValidationError, type AppError, type FieldError } from './errors.js';
import { ptPtErrorMap } from './zod-messages.js';
import { z } from './zod.js';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

const fieldErrorSchema = z
  .object({
    location: z.enum(['params', 'query', 'body', 'header']).optional(),
    pointer: z
      .string()
      .openapi({ description: 'JSON Pointer (RFC 6901) to the field.', example: '/to' }),
    detail: z.string().openapi({ example: 'Campo obrigatório.' }),
  })
  .openapi('FieldError');

export const problemSchema = z
  .object({
    type: z.string().openapi({ example: 'urn:avisa:problem:validation-error' }),
    title: z.string().openapi({ example: 'Os dados do pedido não são válidos' }),
    status: z.number().int().openapi({ example: 400 }),
    detail: z.string().optional(),
    instance: z.string().optional().openapi({ description: 'Path of the request.' }),
    requestId: z.string().openapi({ description: 'Quote it when contacting support.' }),
    errors: z.array(fieldErrorSchema).optional(),
  })
  .catchall(z.unknown())
  .openapi('Problem', { description: 'RFC 9457 problem details.' });

export type Problem = zod.infer<typeof problemSchema>;

function pointerOf(path: readonly PropertyKey[]): string {
  return path
    .map((part) => `/${String(part).replaceAll('~', '~0').replaceAll('/', '~1')}`)
    .join('');
}

/** One FieldError per failing field; an unknown key gets its own pointer. */
export function toFieldErrors(
  error: zod.core.$ZodError,
  location?: FieldError['location'],
): FieldError[] {
  return error.issues.flatMap((issue) => {
    const keys = issue.code === 'unrecognized_keys' ? issue.keys : [undefined];
    return keys.map((key) => ({
      ...(location === undefined ? {} : { location }),
      pointer: pointerOf(key === undefined ? issue.path : [...issue.path, key]),
      detail: issue.message,
    }));
  });
}

/** Parses with the pt-PT messages, so field errors read in Portuguese. */
export function parseWithPtMessages<T extends zod.ZodType>(
  schema: T,
  input: unknown,
): zod.ZodSafeParseResult<zod.output<T>> {
  return schema.safeParse(input, { error: ptPtErrorMap });
}

export function problemFromAppError(error: AppError, instance: string, requestId: string): Problem {
  const problem: Problem = {
    type: error.type,
    title: error.title,
    status: error.status,
    ...(error.detail === undefined ? {} : { detail: error.detail }),
    instance,
    requestId,
    ...(error instanceof ValidationError ? { errors: [...error.errors] } : {}),
  };
  // Extensions follow the standard members and never replace them.
  for (const [name, value] of Object.entries(error.extensions)) {
    if (!(name in problem)) problem[name] = value;
  }
  return problem;
}

export function sendProblem(res: Response, problem: Problem): void {
  res.status(problem.status).type(PROBLEM_CONTENT_TYPE).json(problem);
}
