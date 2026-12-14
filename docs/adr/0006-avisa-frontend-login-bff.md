# 0006. Avisa-Frontend login: Avisa is the OIDC client and keeps the session

- Status: accepted
- Date: 2026-12-15
- Supersedes: the `frontend` credential of [0004](0004-how-identity-reaches-avisa.md)

## Context

ADR 0004 had Avisa-Frontend call Avisa with the person's Autentica access token in
`Authorization: Bearer`. The frontend therefore had to be an OIDC client itself, with a
client secret, its own session store and database, refresh-token handling and its own
reading of roles. That is a second place that holds tokens and a second database to run,
for a console that only talks to Avisa.

Atlas, another INIC portal, already runs the other pattern (Atlas-Backend ADR 0002): the
API is the confidential OIDC client, keeps a server-side session, and the frontend only
reads `/auth/me`. Using the same pattern in Avisa gives INIC one login design to review
and operate.

## Decision

Avisa-Backend is the confidential client of Autentica for people (`AUTENTICA_CLIENT_ID`,
`client_secret_basic`), Authorization Code flow with PKCE (S256), through `openid-client`.

- **Same origin.** Avisa-Frontend proxies `/api/*` to Avisa (Next.js rewrites in
  development, the reverse proxy in production). The browser sees one origin; cookies are
  first-party; there is no CORS. The redirect URI is `<FRONTEND_URL>/api/auth/callback`.
- **Routes** (`src/modules/auth`): `GET /auth/login`, `GET /auth/callback`,
  `GET /auth/me`, `POST /auth/logout` (returns `{logoutUrl}`: Autentica's end-session URL
  with `id_token_hint`), `POST /auth/backchannel-logout` (OpenID Connect Back-Channel
  Logout 1.0, from Autentica). A failed login sends the browser to the frontend's
  `/sessao-terminada?motivo=falha|indisponivel`.
- **Login cookie** `__Host-avisa-login`: state, nonce, PKCE verifier and returnTo, signed
  with `SESSION_SECRET` (HMAC-SHA256), 10 minutes, single use. returnTo is a relative path
  on the frontend, or `/`.
- **Session cookie** `__Host-avisa-session`: 256 random bits, HttpOnly, Secure,
  SameSite=Lax, Path=/. A new id at every login. The database keeps only its SHA-256.
- **Session** (`user_sessions`): subject, name, e-mail, roles, institution id and name,
  Keycloak `sid`, and the ID token (only as `id_token_hint`). No access or refresh token is
  stored: Avisa reads roles and institution from the access token of the code exchange
  (signature, issuer, `azp`, same `sub` as the ID token, not a service account) and drops
  it. Idle timeout 30 minutes, absolute 10 hours (configurable); checked in SQL at every
  request; expired rows purged every 15 minutes.
- **`frontend` access**: the session cookie. The principal is the session's
  `{kind: 'user', userId, roles, institutionId}`, so guards and routes do not change. A
  Bearer token is no longer a way in.
- **CSRF**: every state-changing request with the session cookie needs `Origin` equal to
  `FRONTEND_URL` (or `Sec-Fetch-Site: same-origin`) and `X-Requested-With: XMLHttpRequest`.
  The back-channel logout is exempt (server to server, no cookie).
- **Back-channel logout**: the logout token is checked (signature against the realm JWKS,
  issuer, audience, `iat` at most 2 minutes old, the logout event, `sid` or `sub`, no
  `nonce`); its `jti` is remembered in `seen_logout_tokens` so a replay is refused. Every
  session with that `sid` (or of that `sub`) ends.
- **Configuration**: `FRONTEND_URL`, `AUTENTICA_CLIENT_SECRET` and `SESSION_SECRET` go
  together (vault in production). Without them `/auth` and the `frontend` access answer
  503; the exposed API and the worker do not need them.

## Consequences

- Avisa-Frontend has no OIDC library, no database, no secrets and no role logic. It calls
  `/api/auth/me` once, sends the CSRF header on writes, and follows `logoutUrl`.
- Roles change in Autentica take effect at the next login, not at the next request. The
  idle and absolute timeouts bound how long a removed role lasts; the back-channel logout
  ends it at once when Autentica ends the person's session.
- Autentica's client needs: redirect URI `<FRONTEND_URL>/api/auth/callback`, post-logout
  URI `<FRONTEND_URL>/sessao-terminada`, back-channel logout URL
  `<Avisa API, reachable from Autentica>/auth/backchannel-logout` with "session required".
- The `/auth` routes are reached through the frontend's origin; only
  `/auth/backchannel-logout` must be reachable from Autentica. None of them goes through
  the PDI.
- Rate limits on `/auth/login` and `/auth/callback` are left to the reverse proxy for now.
- **The inbox from other State portals (Phase 2)** is unchanged: those portals call `/me`
  through the PDI with their API key and the user's token, as ADR 0004 describes.
- Rejected:
  - **The frontend as OIDC client (ADR 0004).** Two places hold tokens, a second
    database, refresh in the frontend.
  - **Storing the access and refresh tokens to call Autentica later.** Avisa never calls
    another API on the person's behalf; storing them only adds risk.
  - **An encrypted cookie instead of a session table.** It cannot be ended by a
    back-channel logout.
