/**
 * The Avisa-Frontend login (T5.1, ADR 0006). Avisa is the confidential OIDC client of
 * Autentica and keeps the session; the browser only holds an opaque cookie.
 *
 *   beginLogin          state, nonce, PKCE verifier -> signed login cookie, and the
 *                       Autentica URL to redirect to.
 *   completeLogin       check the login cookie and state, exchange the code, validate
 *                       the ID token, read roles and institution from the access token,
 *                       create the session.
 *   currentSession      the live session behind a cookie (refreshes its idle timer).
 *   logout              end the session; Autentica's end-session URL for the browser.
 *   backchannelLogout   Autentica says a session ended there: end ours too.
 *
 * Logs never carry tokens, cookie values, names, e-mails or subjects (CLAUDE.md rule 6).
 */
import type { JWTVerifyGetKey } from 'jose';
import { readUserAccessToken } from '../../auth/autentica-auth.js';
import type { AutenticaAuthConfig, RoleConfig, SessionLoginConfig } from '../../auth/config.js';
import { InvalidLogoutTokenError, verifyLogoutToken } from '../../auth/logout-token.js';
import { LoginRejectedError, type OidcClient } from '../../auth/oidc.js';
import { frontendUrl, safeReturnTo } from '../../auth/return-to.js';
import {
  LOGIN_COOKIE_TTL_SECONDS,
  newSessionId,
  openLoginTransaction,
  sameSecret,
  sealLoginTransaction,
  sessionKey,
} from '../../auth/session-cookies.js';
import { TokenRejected } from '../../auth/verify.js';
import { BadRequestError, ServiceUnavailableError } from '../../http/errors.js';
import type { Logger } from '../../logging/logger.js';
import { institutionStatusOf } from '../institutions/sync.js';
import type { SessionRecord, SessionRepository } from './repository.js';
import type { CurrentUser, Profile } from './schemas.js';

export interface AuthServiceDeps {
  oidc: OidcClient;
  sessions: SessionRepository;
  login: SessionLoginConfig;
  autentica: AutenticaAuthConfig;
  roles: RoleConfig;
  /** The realm's signing keys (access tokens and back-channel logout tokens). */
  keys: JWTVerifyGetKey;
  /**
   * An institution as Avisa last synced it from Autentica, or null when Avisa does not
   * know it. Autentica's tokens carry the institution's id but not always its name.
   * Left out (tests without a database): every institution counts as active.
   */
  findInstitution?: (id: string) => Promise<{ name: string; status: string } | null>;
  logger: Logger;
}

/**
 * A login that cannot finish. reason: logs only. restartable: the callback only lost
 * track of its login (a reloaded or old callback URL, the login cookie expired, two
 * logins in parallel), so starting a new login fixes it without asking the person.
 */
export class LoginFailedError extends Error {
  constructor(
    readonly reason: string,
    options?: { cause?: unknown; restartable?: boolean },
  ) {
    super(`login failed (${reason})`, options);
    this.name = 'LoginFailedError';
    this.restartable = options?.restartable ?? false;
  }

  readonly restartable: boolean;
}

/**
 * Marks the state of a login the callback restarted by itself. A restarted login that
 * fails again is not restarted: the browser goes to the problem page instead of
 * bouncing between Avisa and Autentica (cookies blocked, clock wrong, ...). "." is not
 * in the base64url alphabet of a random state.
 */
export const RESTARTED_STATE_SUFFIX = '.restarted';

export interface LoginStart {
  /** Autentica's authorization endpoint, with every parameter. */
  redirectTo: string;
  /** Value of the login cookie. */
  loginCookie: string;
}

export interface CallbackInput {
  /** The raw query string of the callback request, without "?". */
  query: string;
  loginCookie: string | undefined;
  /** Session cookie already in the browser, if any: replaced by the new one. */
  previousSessionCookie: string | undefined;
  requestId: string;
}

export interface CallbackOutcome {
  sessionCookie: string;
  redirectTo: string;
}

export interface LogoutOutcome {
  /**
   * Autentica's end_session_endpoint with id_token_hint and post_logout_redirect_uri.
   * null when Autentica cannot be reached: the Avisa session has ended anyway.
   */
  logoutUrl: string | null;
}

export interface AuthService {
  /** restarted: started by the callback after a restartable failure (see LoginFailedError). */
  beginLogin(returnTo: unknown, options?: { restarted?: boolean }): Promise<LoginStart>;
  completeLogin(input: CallbackInput): Promise<CallbackOutcome>;
  currentSession(cookieValue: string | undefined): Promise<SessionRecord | undefined>;
  currentUser(session: SessionRecord): Promise<CurrentUser>;
  logout(cookieValue: string | undefined, requestId: string): Promise<LogoutOutcome>;
  /** Returns how many sessions ended. */
  backchannelLogout(logoutToken: unknown, requestId: string): Promise<number>;
}

const MAX_LOGOUT_TOKEN_LENGTH = 16_384;

const optionalString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

export function authService(deps: AuthServiceDeps): AuthService {
  const { login: settings, logger } = deps;

  return {
    async beginLogin(returnTo, options = {}) {
      const request = await deps.oidc.authorizationRequest(
        options.restarted === true ? { stateSuffix: RESTARTED_STATE_SUFFIX } : {},
      );
      const loginCookie = sealLoginTransaction(
        {
          state: request.state,
          nonce: request.nonce,
          codeVerifier: request.codeVerifier,
          returnTo: safeReturnTo(returnTo),
          expiresAt: Math.floor(Date.now() / 1000) + LOGIN_COOKIE_TTL_SECONDS,
        },
        settings.sessionSecret,
      );
      return { redirectTo: request.url.href, loginCookie };
    },

    async completeLogin(input) {
      const state = new URLSearchParams(input.query).get('state');
      // Restarting is harmless (it is what /auth/login does) but must happen only once.
      const restartable = !state?.endsWith(RESTARTED_STATE_SUFFIX);
      const opened = openLoginTransaction(input.loginCookie, settings.sessionSecret);
      if (!opened.ok) {
        throw new LoginFailedError(`login cookie ${opened.reason}`, { restartable });
      }
      const { transaction } = opened;

      // Checked here as well as by openid-client: a forged callback never reaches the
      // token endpoint.
      if (state === null || !sameSecret(state, transaction.state)) {
        throw new LoginFailedError('state mismatch', { restartable });
      }

      const callbackUrl = new URL(settings.redirectUri);
      callbackUrl.search = input.query;
      let result;
      try {
        result = await deps.oidc.completeLogin(callbackUrl, transaction);
      } catch (error) {
        if (error instanceof LoginRejectedError) {
          throw new LoginFailedError(`rejected by Autentica (${error.code})`, { cause: error });
        }
        throw error;
      }

      const sub = optionalString(result.claims.sub);
      if (sub === null) throw new LoginFailedError('ID token has no sub');
      let user;
      try {
        user = await readUserAccessToken(result.accessToken, {
          config: deps.autentica,
          keys: deps.keys,
          logger,
          expectedSubject: sub,
        });
      } catch (error) {
        if (error instanceof TokenRejected) {
          throw new LoginFailedError(`access token refused (${error.reason})`, { cause: error });
        }
        throw error;
      }

      const sessionCookie = newSessionId();
      const id = sessionKey(sessionCookie);
      if (id === undefined) throw new Error('newSessionId produced an invalid id');
      await deps.sessions.insert({
        id,
        sub,
        name: optionalString(result.claims.name),
        email: optionalString(result.claims.email),
        roles: user.roles,
        institutionId: user.institutionId ?? null,
        institutionName: user.institutionName ?? null,
        sid: optionalString(result.claims.sid),
        idToken: result.idToken,
      });

      // A fresh id on every login (no session fixation); the previous session ends.
      const previous = sessionKey(input.previousSessionCookie);
      if (previous !== undefined) {
        await deps.sessions.delete([previous]).catch((error: unknown) => {
          logger.warn('login: could not delete the previous session', {
            requestId: input.requestId,
            reason: error instanceof Error ? error.name : 'unknown',
          });
        });
      }

      logger.info('login', {
        requestId: input.requestId,
        profiles: profilesOf(user.roles, deps.roles),
      });
      return {
        sessionCookie,
        redirectTo: frontendUrl(settings.frontendOrigin, transaction.returnTo),
      };
    },

    async currentSession(cookieValue) {
      const id = sessionKey(cookieValue);
      return id === undefined ? undefined : deps.sessions.touch(id);
    },

    async currentUser(session) {
      const { institutionId } = session;
      if (institutionId === null) {
        return {
          name: session.name,
          email: session.email,
          institution: null,
          profiles: profilesOf(session.roles, deps.roles),
        };
      }
      // The synced name is current; the token's (kept at login) is the fallback.
      const synced =
        deps.findInstitution === undefined
          ? { name: session.institutionName, status: 'active' }
          : await deps.findInstitution(institutionId);
      return {
        name: session.name,
        email: session.email,
        institution: {
          id: institutionId,
          name: synced?.name ?? session.institutionName,
          status: institutionStatusOf(synced),
        },
        profiles: profilesOf(session.roles, deps.roles),
      };
    },

    async logout(cookieValue, requestId) {
      const id = sessionKey(cookieValue);
      const session = id === undefined ? undefined : await deps.sessions.find(id);
      if (session !== undefined) await deps.sessions.delete([session.id]);

      try {
        const url = await deps.oidc.endSessionUrl({
          // Exactly as registered: Keycloak compares it character by character.
          postLogoutRedirectUri: settings.postLogoutRedirectUri,
          ...(session === undefined ? {} : { idTokenHint: session.idToken }),
        });
        return { logoutUrl: url.href };
      } catch (error) {
        if (!(error instanceof ServiceUnavailableError)) throw error;
        logger.warn('logout: no end-session URL; the Avisa session ended locally only', {
          requestId,
        });
        return { logoutUrl: null };
      }
    },

    async backchannelLogout(logoutToken, requestId) {
      if (
        typeof logoutToken !== 'string' ||
        logoutToken === '' ||
        logoutToken.length > MAX_LOGOUT_TOKEN_LENGTH
      ) {
        throw new BadRequestError('Pedido de logout sem logout_token.');
      }
      let claims;
      try {
        claims = await verifyLogoutToken(logoutToken, {
          issuer: deps.autentica.issuer,
          clientId: deps.autentica.clientId,
          keys: deps.keys,
        });
      } catch (error) {
        if (error instanceof InvalidLogoutTokenError) {
          logger.info('back-channel logout refused', { requestId, reason: error.reason });
          throw new BadRequestError('O logout_token não é válido.', { cause: error });
        }
        logger.warn('back-channel logout: realm keys unavailable', { requestId });
        throw new ServiceUnavailableError(
          'Não foi possível validar o pedido neste momento. Tente novamente mais tarde.',
          { cause: error },
        );
      }

      // Before acting, so two deliveries of one token cannot both run.
      const fresh = await deps.sessions.rememberLogoutToken(
        `${claims.iss} ${claims.jti}`,
        claims.rememberUntil,
      );
      if (!fresh) {
        logger.info('back-channel logout refused', { requestId, reason: 'replayed' });
        throw new BadRequestError('O logout_token já foi usado.');
      }

      const target =
        claims.sid !== undefined
          ? { sid: claims.sid, ...(claims.sub === undefined ? {} : { sub: claims.sub }) }
          : { sub: claims.sub ?? '' };
      const matching = await deps.sessions.matching(target);
      const ended = await deps.sessions.delete(matching.map((s) => s.id));
      // Counts and the kind of target only: sid and sub identify a person.
      logger.info('back-channel logout', {
        requestId,
        by: claims.sid === undefined ? 'sub' : 'sid',
        sessionsEnded: ended,
      });
      return ended;
    },
  };
}

/** The Avisa-Frontend profiles the roles give. */
export function profilesOf(roles: readonly string[], names: RoleConfig): Profile[] {
  const profiles: Profile[] = [];
  if (roles.includes(names.admin)) profiles.push('admin');
  if (roles.includes(names.institutionManager)) profiles.push('institution-manager');
  return profiles;
}
