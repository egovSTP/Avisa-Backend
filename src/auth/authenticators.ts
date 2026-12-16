/**
 * The ways into the API (ADR 0004). Every feature declares one; app.ts mounts the
 * feature behind the matching authenticator. There is deliberately no "public" entry:
 * only /health and /openapi.json are, and they live outside the features.
 *
 * - pdi:      the exposed API (/notifications): State systems through the PDI, with
 *             their Avisa API key.
 * - frontend: Avisa-Frontend (/admin, /me), directly, with the session cookie Avisa set
 *             when the person signed in through Autentica (ADR 0006).
 * - me:       the inbox (/me, T6.3): Avisa-Frontend's session, or a State portal's
 *             backend with its API key and the person's Autentica token (me-auth.ts).
 */
import type { RequestHandler } from 'express';
import type { JWTVerifyGetKey } from 'jose';
import { UnauthorizedError } from '../http/errors.js';
import type { Logger } from '../logging/logger.js';
import type { ApiKeyLookup } from '../modules/api-keys/repository.js';
import type { SessionRepository } from '../modules/auth/repository.js';
import { apiKeyAuth } from './api-key-auth.js';
import type { AuthConfig } from './config.js';
import { meAuth } from './me-auth.js';
import { loginNotConfigured, sessionAuth } from './session-auth.js';

export type Access = 'pdi' | 'frontend' | 'me';

export type Authenticators = Readonly<Record<Access, RequestHandler>>;

export interface AuthenticatorDeps {
  config: AuthConfig;
  apiKeys: ApiKeyLookup;
  /** Needed when config.login is set; without either, the frontend access answers 503. */
  sessions?: SessionRepository;
  /** The realm's signing keys, for the person's token a portal forwards on /me. */
  keys: JWTVerifyGetKey;
  logger: Logger;
}

/** Production wiring: API keys and sessions from PostgreSQL. */
export function createAuthenticators(deps: AuthenticatorDeps): Authenticators {
  const { config, apiKeys, sessions, keys, logger } = deps;
  const pdi = apiKeyAuth({ config: config.apiKey, keys: apiKeys, logger });
  const frontend =
    config.login === undefined || sessions === undefined
      ? loginNotConfigured()
      : sessionAuth({
          sessions,
          frontendOrigin: config.login.frontendOrigin,
          timeouts: {
            idleMinutes: config.login.idleMinutes,
            absoluteMinutes: config.login.absoluteMinutes,
          },
          logger,
        });
  return {
    pdi,
    frontend,
    me: meAuth({
      apiKey: pdi,
      apiKeyHeader: config.apiKey.header,
      session: frontend,
      autentica: config.autentica,
      keys,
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
  return { pdi: refuse, frontend: refuse, me: refuse };
}
