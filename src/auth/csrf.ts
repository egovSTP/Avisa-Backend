/**
 * CSRF check for the cookie-authenticated routes (ADR 0006). The session cookie is
 * SameSite=Lax, which already stops cross-site POSTs in current browsers; this is the
 * second, independent layer. Every state-changing request (anything but GET, HEAD,
 * OPTIONS) must:
 *   1. come from Avisa-Frontend's origin: Origin equal to it, or, when a browser sends
 *      no Origin, Sec-Fetch-Site: same-origin; and
 *   2. carry X-Requested-With: XMLHttpRequest, which a cross-site form cannot send and
 *      cross-origin JavaScript could only send after a CORS preflight Avisa never grants.
 */
import type { Request } from 'express';
import { ForbiddenError } from '../http/errors.js';

export const CSRF_HEADER = { name: 'X-Requested-With', value: 'XMLHttpRequest' } as const;

const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Why the request is refused, or undefined when it may go on. For logs only. */
export function crossSiteReason(req: Request, frontendOrigin: string): string | undefined {
  if (SAFE_METHODS.has(req.method)) return undefined;
  const origin = req.get('origin');
  if (origin !== undefined) {
    if (origin !== frontendOrigin) return 'foreign Origin';
  } else if (req.get('sec-fetch-site') !== 'same-origin') {
    return 'no Origin and Sec-Fetch-Site is not same-origin';
  }
  if (req.get(CSRF_HEADER.name) !== CSRF_HEADER.value) return `missing ${CSRF_HEADER.name}`;
  return undefined;
}

export const CROSS_SITE_DETAIL = 'O pedido foi recusado: não veio do Avisa.';

export function crossSiteError(): ForbiddenError {
  return new ForbiddenError(CROSS_SITE_DETAIL);
}
