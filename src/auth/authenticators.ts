/**
 * The ways into the API (ADR 0004). Every feature declares one; app.ts mounts the
 * feature behind the matching authenticator. There is deliberately no "public" entry:
 * only /health and /openapi.json are, and they live outside the features.
 *
 * - pdi:      the exposed API (/notifications): State systems through the PDI, with
 *             their Avisa API key.
 * - frontend: Avisa-Frontend (/admin, /me), directly, with the user's Autentica token.
 */
import type { RequestHandler } from 'express';
import { UnauthorizedError } from '../http/errors.js';
import type { Logger } from '../logging/logger.js';
import type { ApiKeyLookup } from '../modules/api-keys/repository.js';
import { apiKeyAuth } from './api-key-auth.js';
import { autenticaAuth } from './autentica-auth.js';
import type { AuthConfig } from './config.js';
import { remoteKeySet } from './verify.js';

export type Access = 'pdi' | 'frontend';

export type Authenticators = Readonly<Record<Access, RequestHandler>>;

export interface AuthenticatorDeps {
  config: AuthConfig;
  apiKeys: ApiKeyLookup;
  logger: Logger;
}

/** Production wiring: API keys from PostgreSQL, Autentica's JWKS fetched and cached. */
export function createAuthenticators(deps: AuthenticatorDeps): Authenticators {
  const { config, apiKeys, logger } = deps;
  return {
    pdi: apiKeyAuth({ config: config.apiKey, keys: apiKeys, logger }),
    frontend: autenticaAuth({
      config: config.autentica,
      keys: remoteKeySet(config.autenticaJwksUrl),
      logger,
    }),
  };
}

/**
 * For tools that build the app without serving any feature route (the OpenAPI
 * export): every feature request is refused.
 */
export function refuseAllAuthenticators(): Authenticators {
  const refuse: RequestHandler = () => {
    throw new UnauthorizedError('Autenticação indisponível neste processo.');
  };
  return { pdi: refuse, frontend: refuse };
}
