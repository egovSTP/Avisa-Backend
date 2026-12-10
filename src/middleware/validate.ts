/**
 * validate(): checks a request's params, query and body against zod schemas before the
 * handler runs. On success the parsed values replace req.params, req.query and req.body
 * (so defaults and transforms apply, and the handler's req is typed from the schemas).
 * On failure it raises a ValidationError listing every failing field, in pt-PT.
 *
 *   router.post('/x/:id', validate({ params, body }), (req, res) => { req.body.to ... })
 */
import type { RequestHandler } from 'express';
import type { ParamsDictionary } from 'express-serve-static-core';
import type { z } from 'zod';
import { ValidationError, type FieldError } from '../http/errors.js';
import { parseWithPtMessages, toFieldErrors } from '../http/problem.js';

export interface RequestSchemas<P extends z.ZodType, Q extends z.ZodType, B extends z.ZodType> {
  params?: P;
  query?: Q;
  body?: B;
}

export function validate<
  P extends z.ZodType = z.ZodType<ParamsDictionary>,
  Q extends z.ZodType = z.ZodType<Record<string, unknown>>,
  B extends z.ZodType = z.ZodType,
>(
  schemas: RequestSchemas<P, Q, B>,
): RequestHandler<z.output<P>, unknown, z.output<B>, z.output<Q>> {
  return (req, _res, next) => {
    const errors: FieldError[] = [];
    const parsed: Partial<Record<'params' | 'query' | 'body', unknown>> = {};

    for (const location of ['params', 'query', 'body'] as const) {
      const schema = schemas[location];
      if (schema === undefined) continue;
      const result = parseWithPtMessages(schema, req[location]);
      if (result.success) {
        parsed[location] = result.data;
      } else {
        errors.push(...toFieldErrors(result.error, location));
      }
    }

    if (errors.length > 0) {
      next(new ValidationError(errors));
      return;
    }

    if ('params' in parsed) req.params = parsed.params as z.output<P>;
    if ('body' in parsed) req.body = parsed.body as z.output<B>;
    // Express 5 exposes req.query through a getter: shadow it with the parsed value.
    if ('query' in parsed) {
      Object.defineProperty(req, 'query', {
        value: parsed.query,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    next();
  };
}
