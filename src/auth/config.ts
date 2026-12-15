/**
 * Authentication settings, built once from the validated environment (env.ts).
 * Tests build these objects directly.
 */
import type { Env } from '../config/env.js';

/** Where a request must show it came from the PDI. Both checks are optional. */
export interface PdiSourceConfig {
  /** The PDI gateways' addresses (IPs or CIDR blocks). Unset: any address. */
  allowedIps?: readonly string[];
  /** A header the PDI adds to every call ("Add Header" policy). Unset: not checked. */
  gatewaySecret?: { header: string; value: string };
}

export interface ApiKeyAuthConfig extends PdiSourceConfig {
  /** Lower-case header name the system's API key comes in. */
  header: string;
  /** The same name as configured, for messages. */
  headerLabel: string;
}

export interface AutenticaAuthConfig {
  issuer: string;
  /** Avisa's client in Autentica: the token's azp must name it. */
  clientId: string;
  /** Checked only when set. */
  audience?: string;
  algorithms: readonly string[];
  clockToleranceSeconds: number;
  serviceAccountPrefix: string;
  claims: { institutionId: readonly string[]; institutionName: readonly string[] };
}

/**
 * The Avisa-Frontend login (ADR 0006): Avisa is the confidential OIDC client and keeps
 * the session. Absent when FRONTEND_URL, AUTENTICA_CLIENT_SECRET and SESSION_SECRET are
 * not set: /auth then answers 503 and the frontend access refuses every request.
 */
export interface SessionLoginConfig {
  /** Avisa-Frontend's origin (scheme://host[:port]): the CSRF check compares Origin to it. */
  frontendOrigin: string;
  /** Registered redirect URI: <FRONTEND_URL>/api/auth/callback by default. */
  redirectUri: string;
  /** Where Autentica sends the browser after logout. */
  postLogoutRedirectUri: string;
  clientSecret: string;
  scope: string;
  /** Signs the login cookie. */
  sessionSecret: string;
  idleMinutes: number;
  absoluteMinutes: number;
  /** Plain-http issuer: development and tests only (env.ts refuses it in production). */
  allowInsecureRequests: boolean;
}

export interface RoleConfig {
  /** INIC administrators. */
  admin: string;
  /** Managers of one institution (with the institution claim). */
  institutionManager: string;
}

export interface AuthConfig {
  apiKey: ApiKeyAuthConfig;
  autentica: AutenticaAuthConfig;
  autenticaJwksUrl: URL;
  roles: RoleConfig;
  login?: SessionLoginConfig;
}

export function authConfigFromEnv(env: Env): AuthConfig {
  const issuer = env.AUTENTICA_ISSUER.replace(/\/+$/, '');
  return {
    apiKey: {
      header: env.API_KEY_HEADER.toLowerCase(),
      headerLabel: env.API_KEY_HEADER,
      ...(env.PDI_ALLOWED_IPS === undefined || env.PDI_ALLOWED_IPS.length === 0
        ? {}
        : { allowedIps: env.PDI_ALLOWED_IPS }),
      ...(env.PDI_GATEWAY_SECRET === undefined
        ? {}
        : {
            gatewaySecret: { header: env.PDI_GATEWAY_SECRET_HEADER, value: env.PDI_GATEWAY_SECRET },
          }),
    },
    autentica: {
      issuer,
      clientId: env.AUTENTICA_CLIENT_ID,
      ...(env.AUTENTICA_AUDIENCE === undefined ? {} : { audience: env.AUTENTICA_AUDIENCE }),
      algorithms: env.AUTENTICA_JWT_ALGORITHMS,
      clockToleranceSeconds: env.AUTH_CLOCK_TOLERANCE_SECONDS,
      serviceAccountPrefix: env.AUTH_SERVICE_ACCOUNT_PREFIX,
      claims: {
        institutionId: env.AUTH_CLAIM_INSTITUTION_ID,
        institutionName: env.AUTH_CLAIM_INSTITUTION_NAME,
      },
    },
    autenticaJwksUrl: new URL(env.AUTENTICA_JWKS_URL ?? `${issuer}/protocol/openid-connect/certs`),
    roles: { admin: env.AUTH_ROLE_ADMIN, institutionManager: env.AUTH_ROLE_INSTITUTION_MANAGER },
    ...loginConfig(env, issuer),
  };
}

function loginConfig(env: Env, issuer: string): { login?: SessionLoginConfig } {
  const { FRONTEND_URL, AUTENTICA_CLIENT_SECRET, SESSION_SECRET } = env;
  if (
    FRONTEND_URL === undefined ||
    AUTENTICA_CLIENT_SECRET === undefined ||
    SESSION_SECRET === undefined
  ) {
    return {};
  }
  const frontendOrigin = new URL(FRONTEND_URL).origin;
  return {
    login: {
      frontendOrigin,
      redirectUri: env.AUTENTICA_REDIRECT_URI ?? `${frontendOrigin}/api/auth/callback`,
      postLogoutRedirectUri: `${frontendOrigin}${env.AUTH_POST_LOGOUT_PATH}`,
      clientSecret: AUTENTICA_CLIENT_SECRET,
      scope: env.AUTENTICA_SCOPES,
      sessionSecret: SESSION_SECRET,
      idleMinutes: env.SESSION_IDLE_MINUTES,
      absoluteMinutes: env.SESSION_ABSOLUTE_MINUTES,
      allowInsecureRequests: new URL(issuer).protocol === 'http:',
    },
  };
}
