/**
 * Application logger: winston, one JSON object per line, on stdout.
 *
 * Every line carries the request id of the request it belongs to (from the request
 * context) and goes through the redaction layer (redact.ts) before it is written.
 */
import winston from 'winston';
import type { Env } from '../config/env.js';
import { currentRequestId } from './context.js';
import { redactLogEntry } from './redact.js';

export type Logger = winston.Logger;

export interface LoggerOptions {
  level: Env['LOG_LEVEL'];
  /** Process name on every line: avisa-api, avisa-worker. */
  service: string;
  /** Where lines go; defaults to stdout. Tests pass a stream transport to read them. */
  transports?: winston.transport[];
}

const addRequestId = winston.format((entry) => {
  if (entry.requestId === undefined) {
    const requestId = currentRequestId();
    if (requestId !== undefined) entry.requestId = requestId;
  }
  return entry;
});

const redaction = winston.format((entry) => redactLogEntry(entry));

export function createLogger(options: LoggerOptions): Logger {
  return winston.createLogger({
    level: options.level,
    defaultMeta: { service: options.service },
    format: winston.format.combine(
      winston.format.errors({ stack: true }),
      addRequestId(),
      redaction(),
      winston.format.timestamp(),
      winston.format.json(),
    ),
    // winston's Console class is typed apart from its base class; it is a transport.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    transports: options.transports ?? [new winston.transports.Console()],
  });
}
