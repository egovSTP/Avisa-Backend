/**
 * The OIDC relying party (ADR 0006): Avisa is the confidential client of Autentica for
 * Avisa-Frontend, Authorization Code flow with PKCE (S256), through openid-client.
 *
 * - Discovery runs lazily, on the first login, and again after a failure, so the API
 *   starts (and serves the exposed API) while Autentica is down.
 * - ID token: openid-client checks iss, aud, azp, exp, iat and nonce, and state and the
 *   RFC 9207 iss parameter on the callback. enableNonRepudiationChecks adds the JWS
 *   signature against the realm JWKS, which openid-client skips by default over TLS.
 * - Client authentication: client_secret_basic.
 * - The access token of the code exchange is returned to the caller, which reads the
 *   roles and institution from it (src/auth/autentica-auth.ts) and then drops it.
 *   Nothing keeps it.
 */
import * as client from 'openid-client';
import { ServiceUnavailableError } from '../http/errors.js';
import type { Logger } from '../logging/logger.js';

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scope: string;
  /** Plain-http issuer (development, tests); env.ts refuses it in production. */
  allowInsecureRequests: boolean;
}

/** What /auth/login needs to redirect, and to remember in the login cookie. */
export interface AuthorizationRequest {
  url: URL;
  state: string;
  nonce: string;
  codeVerifier: string;
}

export interface CallbackChecks {
  state: string;
  nonce: string;
  codeVerifier: string;
}

export interface ValidatedLogin {
  /** The raw ID token, kept only as id_token_hint for logout. */
  idToken: string;
  /** Its validated claims. */
  claims: Readonly<Record<string, unknown>>;
  /** The access token of the exchange: read once for roles, never stored. */
  accessToken: string;
}

/** Autentica refused the login, or a check on its answer failed: start again. */
export class LoginRejectedError extends Error {
  constructor(
    /** OAuth / openid-client error code, for logs; never token material. */
    readonly code: string,
    options?: { cause?: unknown },
  ) {
    super(`OIDC login rejected (${code})`, options);
    this.name = 'LoginRejectedError';
  }
}

export interface EndSessionParameters {
  /** The session's ID token; without it Autentica asks the person to confirm. */
  idTokenHint?: string;
  /** Registered exactly in the client ("Valid post logout redirect URIs"). */
  postLogoutRedirectUri: string;
}

export interface AuthorizationOptions {
  /**
   * Appended to the random state (outside the base64url alphabet, so it can be told
   * apart). Autentica returns the state unchanged, so a marker here survives the round
   * trip even when the browser stores no cookies.
   */
  stateSuffix?: string;
}

export interface OidcClient {
  authorizationRequest(options?: AuthorizationOptions): Promise<AuthorizationRequest>;
  /** Exchanges the code from `callbackUrl` and validates the ID token. */
  completeLogin(callbackUrl: URL, checks: CallbackChecks): Promise<ValidatedLogin>;
  /** Autentica's end_session_endpoint with the logout parameters (and client_id). */
  endSessionUrl(parameters: EndSessionParameters): Promise<URL>;
}

const UNAVAILABLE =
  'O serviço de autenticação (Autentica) não está disponível. Tente novamente mais tarde.';

export function createOidcClient(settings: OidcSettings, logger: Logger): OidcClient {
  let configuration: Promise<client.Configuration> | undefined;

  const configure = (): Promise<client.Configuration> => {
    configuration ??= client
      .discovery(
        new URL(settings.issuer),
        settings.clientId,
        undefined,
        client.ClientSecretBasic(settings.clientSecret),
        {
          execute: [
            client.enableNonRepudiationChecks,
            // eslint-disable-next-line @typescript-eslint/no-deprecated -- plain-http Keycloak in development only
            ...(settings.allowInsecureRequests ? [client.allowInsecureRequests] : []),
          ],
        },
      )
      .catch((error: unknown) => {
        configuration = undefined; // retry on the next login
        logger.warn('OIDC discovery failed', { reason: describe(error) });
        throw new ServiceUnavailableError(UNAVAILABLE, { cause: error });
      });
    return configuration;
  };

  return {
    async authorizationRequest(options = {}) {
      const config = await configure();
      const codeVerifier = client.randomPKCECodeVerifier();
      const state = `${client.randomState()}${options.stateSuffix ?? ''}`;
      const nonce = client.randomNonce();
      const url = client.buildAuthorizationUrl(config, {
        redirect_uri: settings.redirectUri,
        scope: settings.scope,
        state,
        nonce,
        code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
        code_challenge_method: 'S256',
      });
      return { url, state, nonce, codeVerifier };
    },

    async completeLogin(callbackUrl, checks) {
      const config = await configure();
      let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
      try {
        tokens = await client.authorizationCodeGrant(config, callbackUrl, {
          pkceCodeVerifier: checks.codeVerifier,
          expectedState: checks.state,
          expectedNonce: checks.nonce,
          idTokenExpected: true,
        });
      } catch (error) {
        throw classify(error);
      }
      const claims = tokens.claims();
      if (tokens.id_token === undefined || claims === undefined) {
        throw new LoginRejectedError('missing_id_token');
      }
      return { idToken: tokens.id_token, claims, accessToken: tokens.access_token };
    },

    async endSessionUrl({ idTokenHint, postLogoutRedirectUri }) {
      const config = await configure();
      try {
        return client.buildEndSessionUrl(config, {
          post_logout_redirect_uri: postLogoutRedirectUri,
          ...(idTokenHint === undefined ? {} : { id_token_hint: idTokenHint }),
        });
      } catch (error) {
        throw new ServiceUnavailableError(UNAVAILABLE, { cause: error });
      }
    },
  };
}

/** Transport failures are Autentica being down (503); anything else is a rejected login. */
function classify(error: unknown): Error {
  const code = errorCode(error);
  if (error instanceof TypeError || code === 'OAUTH_TIMEOUT' || code === 'OAUTH_ABORT') {
    return new ServiceUnavailableError(UNAVAILABLE, { cause: error });
  }
  return new LoginRejectedError(code, { cause: error });
}

function errorCode(error: unknown): string {
  if (
    error instanceof client.ResponseBodyError ||
    error instanceof client.AuthorizationResponseError
  ) {
    return error.error; // OAuth error code, e.g. invalid_grant, access_denied
  }
  if (error instanceof client.ClientError) return error.code ?? 'client_error';
  return error instanceof Error ? error.name : 'unknown';
}

/** Error name and code only: messages and causes may quote server responses. */
function describe(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? `${error.name} (${code})` : error.name;
}
