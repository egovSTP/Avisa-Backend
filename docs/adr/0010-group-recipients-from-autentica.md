# 0010. Group recipients resolved from Autentica

- Status: proposed
- Date: 2026-12-15

## Context

Systems such as GovPay need to tell "the managers of institution X" about an event in the
app (T6.2), not one named person. Who those people are is already decided in Autentica:
the system is a Keycloak client, its profiles are client roles, and institution admins
give them to people or to groups (`/Portal/<CODE>/…`, `/Instituicoes/GOV-<CODE>-…`).
Autentica has one rule for "this person belongs to the institution"
(`userBelongsToInstitution`). Avisa must reach exactly those people, never invent a
second model, and never hold more personal data than it needs.

A group can have hundreds of members. T6.1 wrote a single inbox item in the delivery's own
transaction, so the item and `delivered` commit together. Doing that for hundreds of items
makes one long transaction that a crash or a job expiry throws away entirely.

## Decision

Avisa resolves a group **when it delivers**, in the worker, through the Keycloak Admin
REST API, with **its own confidential client** (service account only, read-only
`view-users` and `view-clients`), and applies Autentica's rules as they are:

- members = users holding the client role directly + members of every group holding it,
  subgroups included; enabled users only; then only those who belong to the target
  institution (exactly one institution attribute value, equal to its id). The rule is
  ported from Autentica, with its tests;
- the request stores only (client, role, institution). The system's own Keycloak client
  (`systems.autentica_client_id`) is the only one it can name; another institution needs a
  grant in the admin API (`systems.group_institution_ids`);
- inapp only: no SMS or e-mail to groups;
- the member list is never stored on the notification: the inbox items are the record. A
  worker caches a resolution in memory for a few minutes (`GROUP_CACHE_SECONDS`);
- the fan-out writes the inbox items in **chunks that each commit on their own**, while the
  delivery stays locked by its run; then `delivered` and the member count
  (`deliveries.recipient_count`) commit in the delivery's transaction. A run cut short
  resumes: the people who already have their item are skipped (`ON CONFLICT DO NOTHING`).
- an unknown role fails with `GROUP_ROLE_NOT_FOUND`; nobody in the group fails with
  `GROUP_EMPTY` (never `delivered`); Keycloak unreachable is retried.

## Consequences

- A group's first members can see the notification before its delivery is `delivered`.
  If every attempt then fails (Keycloak down for all of them after a partial run), the
  delivery ends `failed` although some people have it. Accepted: it reports no success it
  did not get, and the inbox items show who was reached.
- Avisa depends on the Admin API at delivery time; a Keycloak outage delays group
  notifications (retries), never single-person ones.
- Avisa holds one more credential (`AUTENTICA_ADMIN_CLIENT_SECRET`), read-only on the
  realm. INIC creates the client by hand (docs/autentica-groups.md).
- A worker needs a second database connection per in-app job for the chunks: counted in
  the pool size.
- Membership is as of delivery (plus the cache), not as of the request.
- Rejected: resolving in the request (slow under the PDI's timeouts, and it would hold the
  member list in the request); copying Autentica's groups into Avisa's database (stale,
  more personal data); asking Autentica's backend (no such API, and it would couple Avisa
  to Autentica's admin client); one transaction for the whole fan-out (lost on any crash or
  expiry, long locks).
