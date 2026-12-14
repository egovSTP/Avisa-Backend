/**
 * What every /admin path shares in the OpenAPI document (T4.1): the "admin" tag, the
 * session cookie (registered by /auth, ADR 0006) and the usual error answers. Not
 * published on the PDI: Avisa-Frontend calls these routes directly.
 */
import { problemResponse } from '../../http/openapi.js';

export const ADMIN_TAG = 'admin';

export const ADMIN_SECURITY = [{ Session: [] }];

/** 401 and 403 always; 400 when the route reads input; write: the admin-only 403. */
export function adminProblems(options: { write?: boolean } = {}) {
  return {
    400: problemResponse('O pedido não é válido; errors indica cada campo.'),
    401: problemResponse('Sem sessão, ou a sessão terminou.'),
    403: problemResponse(
      options.write === true
        ? 'Só administradores do Avisa (ou pedido de outra origem).'
        : 'Sem perfil de administrador ou de gestor de instituição.',
    ),
  };
}
