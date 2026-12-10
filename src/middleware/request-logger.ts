import type { RequestHandler } from 'express';
import type { Logger } from '../logging/logger.js';

/**
 * One log line per request: method, path, status and duration. Never the body or the
 * headers. The query string goes through the redaction layer like everything else.
 */
export function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const started = process.hrtime.bigint();
    const fields = (): Record<string, unknown> => ({
      requestId: res.locals.requestId,
      method: req.method,
      path: req.originalUrl,
      durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
    });
    res.on('finish', () => {
      logger.info('request completed', { ...fields(), status: res.statusCode });
    });
    res.on('close', () => {
      if (!res.writableFinished) logger.info('request aborted by the client', fields());
    });
    next();
  };
}
