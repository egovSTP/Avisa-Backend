export { apiKeyAuth, type ApiKeyAuthOptions } from './api-key-auth.js';
export {
  readPortalUserToken,
  readUserAccessToken,
  type PortalUserClaims,
  type UserClaims,
} from './autentica-auth.js';
export { meAuth, USER_TOKEN_HEADER, type MeAuthOptions } from './me-auth.js';
export { sessionAuth, type SessionAuthOptions } from './session-auth.js';
export {
  createAuthenticators,
  refuseAllAuthenticators,
  type Access,
  type AuthenticatorDeps,
  type Authenticators,
} from './authenticators.js';
export {
  authConfigFromEnv,
  type ApiKeyAuthConfig,
  type AuthConfig,
  type AutenticaAuthConfig,
  type PdiSourceConfig,
  type RoleConfig,
  type SessionLoginConfig,
} from './config.js';
export { requireAdmin, requireInstitutionManager, requireSystem, requireUser } from './guards.js';
export {
  principalOf,
  type Principal,
  type SystemPrincipal,
  type UserPrincipal,
} from './principal.js';
export { remoteKeySet } from './verify.js';
