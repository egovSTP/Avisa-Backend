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
  claims: { institutionId: readonly string[] };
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
      claims: { institutionId: env.AUTH_CLAIM_INSTITUTION_ID },
    },
    autenticaJwksUrl: new URL(env.AUTENTICA_JWKS_URL ?? `${issuer}/protocol/openid-connect/certs`),
    roles: { admin: env.AUTH_ROLE_ADMIN, institutionManager: env.AUTH_ROLE_INSTITUTION_MANAGER },
  };
}
