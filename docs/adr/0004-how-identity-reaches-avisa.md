# 0004. How identity reaches Avisa

- Status: accepted; the `frontend` credential is superseded by [0006](0006-avisa-frontend-login-bff.md)
- Date: 2026-12-11
- Amends: [0003](0003-access-only-through-the-pdi.md)

## Context

ADR 0003 put every route behind the PDI and had Avisa read the backend JWT that WSO2
forwards. There are two kinds of caller, though:

- **State systems** call the exposed API (`/notifications`) through the PDI. WSO2
  already checks their PDI token (issued by Autentica) and applies subscriptions,
  throttling and the traffic log.
- **People** use Avisa-Frontend: INIC administrators and institution managers on
  `/admin`, and users reading their inbox on `/me`. Avisa-Frontend is Avisa's own
  console, not a State system. Sending its calls through the PDI would need a WSO2
  subscription for our own UI and a second token exchange, for no gain.

Reading the backend JWT ties Avisa to how WSO2 is configured: the claim names, the
signing keys, and how an application maps to a system. An API key that Avisa issues to
each system is simpler, and follows the model gateway_core already runs for its
partners: the PDI token at the gateway, plus an application key at the backend.

## Decision

There are two ways in. Each feature declares which one it accepts. `app.ts` mounts the
feature behind the matching authenticator, before the body is parsed. No feature can
be public: only `/health` and `/openapi.json` are.

| Access     | Used by          | Credential                                               |
| ---------- | ---------------- | -------------------------------------------------------- |
| `pdi`      | `/notifications` | `X-API-Key`: the system's Avisa API key, through the PDI |
| `frontend` | `/admin`, `/me`  | `Authorization: Bearer <Autentica access token>`         |

**Systems (`apiKeyAuth`).** Avisa issues each system one or more keys:
`avisa_` followed by 43 base64url characters (256 random bits). Only the SHA-256 hash
and a public prefix (`avisa_` plus 8 characters) are stored, in `system_api_keys`. The
key is shown once when it is issued. The system then registers on the PDI as usual,
and the PDI applies its token in front of the API. On each request the middleware
checks:

1. The source (defence in depth, optional): the TCP peer is in `PDI_ALLOWED_IPS`,
   and/or the request carries `PDI_GATEWAY_SECRET`, which the PDI adds with an "Add
   Header" policy. It never reads `X-Forwarded-For`.
2. The key: well formed, its hash known, not revoked, not expired.
3. The system: active.

The result is `{kind: 'system', systemId, systemName, institutionId, apiKeyPrefix}`.
Several keys can be active at once, so a system can rotate without downtime. Keys
are revoked, never deleted. Last use is recorded at most once a minute.

**People (`autenticaAuth`).** The middleware checks the signature against the realm's
JWKS (cached for 10 minutes; an unknown `kid` triggers a refetch at most every 30
seconds), the issuer (the realm), the audience if one is configured, and `exp`, with
30 seconds of clock skew. The token must have `typ` = `Bearer` (an access token, not
an ID token), `azp` = Avisa's client, and a `sub`, and must not belong to a service
account. Roles are the realm roles plus the roles of Avisa's client; the institution
comes from the institution claim. The result is `{kind: 'user', userId, roles,
institutionId}`.

**Guards.** `requireSystem()`, `requireUser()`, `requireAdmin(roles)` and
`requireInstitutionManager(roles)` (the role plus an institution claim) answer 403. A
route mounted without an authenticator answers 401.

**Responses.** 401 means no credential or an invalid one. 403 means the request did not
come from the PDI, the system is not active, or the role is wrong. 503 means the
Autentica JWKS cannot be fetched. Every refusal is logged with its reason, and with
the key's prefix for API keys. Callers get a generic pt-PT problem+json. Keys and
tokens are never logged.

Header names, the issuer, the client, claim names and role names are configuration
(`.env.example`). No identity is ever taken from the body or the query.

**The inbox from other State portals (Phase 2).** When portals such as GovPay show the
Avisa bell, the portal will call `/me` through the PDI with its own API key, plus the
user's Autentica access token. Avisa will verify that token itself, and check that it
was issued to the client registered for that system (a new `systems` column). The
portal can then only act for users who signed in to it, never for a user id it names.
This is built with the inbox routes (T6.3, T8.3). Until then, `/me` serves only
Avisa-Frontend.

_Amended by T6.3 (2026-12-15)._ Built as the `me` access (`src/auth/me-auth.ts`): the
API-key header decides the caller; without it, `/me` is the session access of ADR 0006.
With it, the key is checked as on `/notifications`, then the person's token comes in
`X-User-Token` and is checked for signature, realm issuer, expiry, `typ` Bearer, a
person (not a service account), and `azp` equal to the system's
`systems.autentica_client_id`: the column T6.2 added for groups, not a new one. The
audience is not checked: `AUTENTICA_AUDIENCE` describes Avisa's own tokens. A system
without that client id gets 403. The portal sees, counts, reads and removes only the
items its own system sent; the person sees all of them in Avisa-Frontend. Browsers
never call `/me` across origins: Avisa-Frontend goes through its own `/api` proxy, and
portals call from their backend, so Avisa sends no CORS headers. `/me` is published on
the PDI with T8.3.

## Consequences

- CLAUDE.md rule 1 names both ways in. ADR 0003 still holds in that systems reach Avisa
  only through the PDI; its rejection of Avisa-issued API keys is reversed here.
- Avisa issues and revokes keys: with the CLI now (`npm run api-keys`), and with the
  admin API (T4.1) later. A key must reach the system through a secure channel.
- `systems.wso2_application_id` is now reference only, and optional.
- A leaked key works only from where the source checks allow. In production, set
  `PDI_GATEWAY_SECRET` or `PDI_ALLOWED_IPS`; the API logs a warning at start-up when
  neither is set.
- Avisa-Frontend is reachable without the PDI, so the network must expose `/admin`
  and `/me` to it. Throttling and auditing those calls is Avisa's job, not WSO2's.
- **To confirm:**
  - The client id and role names of Avisa's Autentica client, still to be created.
    The role names (`avisa-admin`, `avisa-institution-manager`) are placeholders.
  - That the PDI passes `X-API-Key` through to the backend.
- Rejected:
  - **Verifying the WSO2 backend JWT.** Couples Avisa to WSO2's claims, keys and
    application mapping; the API key needs none of it.
  - **One shared key configured in the PDI.** It cannot tell systems apart.
  - **Storing keys encrypted, or in a vault.** Avisa never needs them back; a hash
    is enough.
  - **Avisa-Frontend through the PDI.** A WSO2 subscription for our own UI, with no
    gain.
  - **Trusting `X-Forwarded-For` for the allowlist.** Any caller can write it.
