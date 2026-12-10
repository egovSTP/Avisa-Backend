import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-request context, available anywhere in the call chain of a request without
 * passing it around. The logger reads the request id from here.
 */
export interface RequestContext {
  requestId: string;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

export function currentRequestId(): string | undefined {
  return requestContext.getStore()?.requestId;
}
