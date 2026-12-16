/**
 * Test helpers for the Avisa-Frontend login: sessions in memory (same contract as
 * pgSessionRepository, without timeouts; the SQL one is tested against PostgreSQL) and
 * a fake Autentica OIDC client. Nothing here talks to a real Autentica.
 */
import type { JWTPayload } from 'jose';
import type { SessionLoginConfig } from '../../src/auth/config.js';
import { LoginRejectedError, type OidcClient } from '../../src/auth/oidc.js';
import type {
  NewSession,
  SessionRecord,
  SessionRepository,
} from '../../src/modules/auth/repository.js';
import { autenticaUserClaims, mintToken, type TestSigner } from './auth.js';

export const TEST_FRONTEND_ORIGIN = 'https://avisa.test';

export function testLoginConfig(overrides: Partial<SessionLoginConfig> = {}): SessionLoginConfig {
  return {
    frontendOrigin: TEST_FRONTEND_ORIGIN,
    redirectUri: `${TEST_FRONTEND_ORIGIN}/api/auth/callback`,
    postLogoutRedirectUri: `${TEST_FRONTEND_ORIGIN}/sessao-terminada`,
    clientSecret: 'test-client-secret',
    scope: 'openid profile email',
    sessionSecret: 'a-test-session-secret-of-at-least-32-chars',
    idleMinutes: 30,
    absoluteMinutes: 600,
    allowInsecureRequests: false,
    ...overrides,
  };
}

export interface MemorySessions extends SessionRepository {
  rows: Map<string, SessionRecord>;
}

export function memorySessionRepository(): MemorySessions {
  const rows = new Map<string, SessionRecord>();
  const seen = new Set<string>();
  return {
    rows,
    insert(session: NewSession) {
      const now = new Date();
      rows.set(session.id, { ...session, createdAt: now, lastSeenAt: now });
      return Promise.resolve();
    },
    touch(id) {
      const row = rows.get(id);
      if (row !== undefined) row.lastSeenAt = new Date();
      return Promise.resolve(row);
    },
    find(id) {
      return Promise.resolve(rows.get(id));
    },
    delete(ids) {
      let count = 0;
      for (const id of ids) if (rows.delete(id)) count += 1;
      return Promise.resolve(count);
    },
    matching(target) {
      return Promise.resolve(
        [...rows.values()].filter((row) =>
          target.sid === undefined
            ? row.sub === target.sub
            : row.sid === target.sid && (target.sub === undefined || row.sub === target.sub),
        ),
      );
    },
    rememberLogoutToken(key) {
      if (seen.has(key)) return Promise.resolve(false);
      seen.add(key);
      return Promise.resolve(true);
    },
    purgeExpired() {
      return Promise.resolve(0);
    },
  };
}

export const AUTHORIZE_URL = 'https://autentica.test/realms/gov/protocol/openid-connect/auth';
export const END_SESSION_URL = 'https://autentica.test/realms/gov/protocol/openid-connect/logout';

export interface FakeOidc extends OidcClient {
  /** Who the next login is: claims of the ID token and of the access token. */
  next: { idClaims: JWTPayload; accessClaims: JWTPayload };
  /** Make the next calls fail as if Autentica were down / refused the code. */
  failWith: Error | undefined;
}

/** Autentica stand-in: issues a fixed state per request and signs access tokens. */
export function fakeOidc(signer: TestSigner): FakeOidc {
  let counter = 0;
  const pending = new Map<string, { nonce: string; codeVerifier: string }>();
  const fake: FakeOidc = {
    next: {
      idClaims: {
        sub: autenticaUserClaims().sub,
        name: 'Ana Costa',
        email: 'ana.costa@inic.gov.st',
        sid: 'keycloak-sid-1',
      },
      accessClaims: autenticaUserClaims(),
    },
    failWith: undefined,
    authorizationRequest(options = {}) {
      if (fake.failWith !== undefined) return Promise.reject(fake.failWith);
      counter += 1;
      const state = `state-${String(counter)}${options.stateSuffix ?? ''}`;
      const nonce = `nonce-${String(counter)}`;
      const codeVerifier = `verifier-${String(counter)}-`.padEnd(43, 'x');
      pending.set(state, { nonce, codeVerifier });
      const url = new URL(AUTHORIZE_URL);
      url.searchParams.set('state', state);
      return Promise.resolve({ url, state, nonce, codeVerifier });
    },
    async completeLogin(callbackUrl, checks) {
      if (fake.failWith !== undefined) throw fake.failWith;
      const state = callbackUrl.searchParams.get('state');
      const expected = state === null ? undefined : pending.get(state);
      if (
        expected?.nonce !== checks.nonce ||
        expected.codeVerifier !== checks.codeVerifier ||
        callbackUrl.searchParams.get('code') !== 'good-code'
      ) {
        throw new LoginRejectedError('invalid_grant');
      }
      pending.delete(state ?? '');
      return {
        idToken: `id-token-for-${String(fake.next.idClaims.sub)}`,
        claims: fake.next.idClaims,
        accessToken: await mintToken(fake.next.accessClaims, { signer }),
      };
    },
    endSessionUrl({ idTokenHint, postLogoutRedirectUri }) {
      if (fake.failWith !== undefined) return Promise.reject(fake.failWith);
      const url = new URL(END_SESSION_URL);
      url.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri);
      if (idTokenHint !== undefined) url.searchParams.set('id_token_hint', idTokenHint);
      return Promise.resolve(url);
    },
  };
  return fake;
}
