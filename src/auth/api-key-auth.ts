/**
 * apiKeyAuth: authenticates State systems on the exposed API (ADR 0004).
 *
 * Systems call the API through the PDI. WSO2 checks their PDI token there and passes
 * the request on with the system's Avisa API key (X-API-Key by default). Here:
 *
 *   1. The request came from the PDI (optional IP allowlist and gateway secret).
 *   2. The key is well formed, its hash is known, and it is neither revoked nor expired.
 *   3. Its system is active.
 *   4. req.principal = the system.
 *
 * 401: no key, or not a valid one. 403: not from the PDI, or system not active. Every
 * refusal is logged with its reason and the key's prefix (never the key); the caller
 * only gets a generic problem+json.
 */
import type { RequestHandler } from 'express';
import { ForbiddenError, UnauthorizedError } from '../http/errors.js';
import type { Logger } from '../logging/logger.js';
import { hashApiKey, isWellFormedApiKey, prefixOf } from '../modules/api-keys/keys.js';
import type { ApiKeyLookup } from '../modules/api-keys/repository.js';
import type { ApiKeyAuthConfig } from './config.js';
import { pdiSourceCheck } from './pdi-source.js';
import type { SystemPrincipal } from './principal.js';

export interface ApiKeyAuthOptions {
  config: ApiKeyAuthConfig;
  keys: ApiKeyLookup;
  logger: Logger;
  now?: () => Date;
}

const INVALID_KEY = 'A chave de API não é válida ou foi revogada.';

export function apiKeyAuth(options: ApiKeyAuthOptions): RequestHandler {
  const { config, keys, logger } = options;
  const now = options.now ?? (() => new Date());
  const cameFromPdi = pdiSourceCheck(config);

  const reject = (reason: string, error: Error, extra: Record<string, unknown> = {}): never => {
    logger.info('authentication rejected', { via: 'api-key', reason, ...extra });
    throw error;
  };

  return async (req, _res, next) => {
    const notFromPdi = cameFromPdi(req);
    if (notFromPdi !== undefined) {
      reject(notFromPdi, new ForbiddenError('O pedido não chegou através da PDI.'), {
        peer: req.socket.remoteAddress,
      });
    }

    const key = req.get(config.header)?.trim();
    if (key === undefined || key === '') {
      reject(
        'no API key',
        new UnauthorizedError(
          `O pedido não traz a chave de API do sistema (cabeçalho ${config.headerLabel}).`,
        ),
      );
      return;
    }
    if (!isWellFormedApiKey(key)) {
      reject('malformed API key', new UnauthorizedError(INVALID_KEY));
    }

    const prefix = prefixOf(key);
    const match = await keys.findByHash(hashApiKey(key));
    if (match === null) {
      reject('unknown API key', new UnauthorizedError(INVALID_KEY), { prefix });
      return;
    }
    if (match.revokedAt !== null) {
      reject('revoked API key', new UnauthorizedError(INVALID_KEY), { prefix });
    }
    if (match.expiresAt !== null && match.expiresAt <= now()) {
      reject('expired API key', new UnauthorizedError(INVALID_KEY), { prefix });
    }
    if (match.system.status !== 'active') {
      reject(
        `system ${match.system.status}`,
        new ForbiddenError('O sistema que fez o pedido não está ativo no Avisa.'),
        { prefix, system: match.system.name },
      );
    }

    // Bookkeeping only: a failure here must not refuse a valid request.
    keys.markUsed(match.keyId).catch((error: unknown) => {
      logger.warn('could not record API key use', { prefix, error });
    });

    const principal: SystemPrincipal = {
      kind: 'system',
      systemId: match.system.id,
      systemName: match.system.name,
      institutionId: match.system.institutionId,
      apiKeyPrefix: match.prefix,
      ...(match.system.autenticaClientId === null
        ? {}
        : { autenticaClientId: match.system.autenticaClientId }),
    };
    req.principal = principal;
    next();
  };
}
