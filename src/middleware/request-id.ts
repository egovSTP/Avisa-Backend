import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { requestContext } from '../logging/context.js';

export const REQUEST_ID_HEADER = 'X-Request-Id';

/** What we accept from the PDI; anything else is replaced, so it is safe to log and echo. */
const ACCEPTED_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

declare module 'express-serve-static-core' {
  interface Locals {
    requestId: string;
  }
}

/**
 * Uses the X-Request-Id the PDI forwards, or makes one, then echoes it in the response
 * and runs the rest of the request inside a request context (for the logger).
 */
export function requestId(): RequestHandler {
  return (req, res, next) => {
    const incoming = req.get(REQUEST_ID_HEADER);
    const id =
      incoming !== undefined && ACCEPTED_REQUEST_ID.test(incoming) ? incoming : randomUUID();
    res.locals.requestId = id;
    res.set(REQUEST_ID_HEADER, id);
    requestContext.run({ requestId: id }, next);
  };
}
