import type { RequestHandler } from 'express';
import type { Logger } from '../logging/logger.js';

/** Paths whose query string is never logged. */
export const PATHS_WITHOUT_QUERY_IN_LOGS: ReadonlySet<string> = new Set(['/admin/people']);

export function loggedPath(originalUrl: string): string {
  const [path = ''] = originalUrl.split('?');
  return PATHS_WITHOUT_QUERY_IN_LOGS.has(path.replace(/\/+$/, '').toLowerCase())
    ? path
    : originalUrl;
}

/**
 * One log line per request: method, path, status and duration. Never the body or the
 * headers. The query string goes through the redaction layer like everything else,
 * except on the paths whose query is personal data (GET /admin/people?email=, T9.1):
 * there only the path is logged, whatever the answer (401 and 403 included).
 */
export function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const started = process.hrtime.bigint();
    const fields = (): Record<string, unknown> => ({
      requestId: res.locals.requestId,
      method: req.method,
      path: loggedPath(req.originalUrl),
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
