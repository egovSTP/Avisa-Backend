# Group recipients from Autentica

For INIC's Autentica (Keycloak) operators and for the teams of State systems that send to
groups. The design is in [ADR 0010](adr/0010-group-recipients-from-autentica.md); the task
is T6.2.

A system can send an in-app notification to a group, for example "the managers of the
DGRN": the people of an institution who hold one of the system's profiles in Autentica.
Avisa follows Autentica's own model and invents none:

- a system is a Keycloak client registered in Autentica, and its profiles are the
  client's roles;
- institution admins give a role to people directly, or to groups (`/Portal/<CODE>/…` and
  the AD groups `/Instituicoes/GOV-<CODE>-<Function>`); a group's role reaches the members
  of its subgroups too;
- a person belongs to an institution when the institution attribute (Autentica's
  `INSTITUTION_CLAIM`, by default `institutionId`, mapped from AD `company`) has exactly
  one value, equal to the institution's id. A person with several values belongs to none.

## 1. The Keycloak client INIC creates

Avisa reads the realm with a client of its own, created by hand in the Admin Console of
the realm Autentica uses (`gov` in production). Never reuse Autentica's
`iam-portal-admin`, nor Avisa's login client (`AUTENTICA_CLIENT_ID`): Avisa refuses to
start with either.

1. `Clients` → `Create client`
   - Client ID: `avisa-groups`
   - Client authentication: **On** (confidential)
   - Authentication flow: **Service accounts roles only**. Standard flow, direct access
     grants and implicit flow off.
2. `Service accounts roles` → `Assign role` → filter by clients → `realm-management`.
   Assign **only** these two read-only roles:

   | Role           | Why                                                                                                                   |
   | -------------- | --------------------------------------------------------------------------------------------------------------------- |
   | `view-clients` | Find the system's client by its clientId, check the role exists, list who holds it directly and which groups hold it. |
   | `view-users`   | List a group's members (with their attributes, for the institution rule) and its subgroups.                           |

   `query-clients`, `query-users` and `query-groups` alone are not enough: they allow
   searches but not the role members, group members or user attributes Avisa needs. No
   `manage-*` role, no `realm-admin`, no `impersonation`.

3. `Credentials` → copy the client secret into the vault as `AUTENTICA_ADMIN_CLIENT_SECRET`
   (never into a file or a ticket).
4. Optional, recommended: restrict the service account further with Fine-Grained Admin
   Permissions, as Autentica's README suggests for its own client. Confirm the role names
   above against the Keycloak version actually installed before relying on them.

Avisa only ever sends `GET` to the Admin API with this client: these reads, and the token
request.

| Read                                                      | For                                           |
| --------------------------------------------------------- | --------------------------------------------- |
| `GET /admin/realms/{realm}/clients?clientId=…`            | the system's client                           |
| `GET …/clients/{id}/roles/{role}`                         | the role exists (else `GROUP_ROLE_NOT_FOUND`) |
| `GET …/clients/{id}/roles/{role}/users`                   | people holding the role directly              |
| `GET …/clients/{id}/roles/{role}/groups`                  | groups holding the role                       |
| `GET …/groups/{id}/members`, `GET …/groups/{id}/children` | their members and subgroups, at any depth     |

## 2. Environment

Worker and API. Only the first two are needed; both or neither.

| Variable                          | Default                          | Meaning                                                                                                                         |
| --------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `AUTENTICA_ADMIN_CLIENT_ID`       | none                             | `avisa-groups`. Without it the API refuses group requests (400).                                                                |
| `AUTENTICA_ADMIN_CLIENT_SECRET`   | none                             | From the vault.                                                                                                                 |
| `AUTENTICA_ADMIN_URL`             | the server of `AUTENTICA_ISSUER` | Keycloak's base URL for the Admin API, e.g. an internal address. https in production. The realm is always `AUTENTICA_ISSUER`'s. |
| `AUTENTICA_ADMIN_TIMEOUT_SECONDS` | `10`                             | Per Admin API call.                                                                                                             |
| `AUTENTICA_INSTITUTION_ATTRIBUTE` | `institutionId`                  | The user attribute with the institution id. Must equal Autentica's `INSTITUTION_CLAIM`.                                         |
| `GROUP_CACHE_SECONDS`             | `300`                            | How long a worker reuses a group's members, per (client, role, institution). `0`: never.                                        |
| `GROUP_FANOUT_CHUNK_SIZE`         | `250`                            | Inbox items written per transaction.                                                                                            |

## 3. Setting up a system

Through the admin API (`PATCH /admin/systems/{id}`, admins only; audited):

```json
{ "autenticaClientId": "govpay", "groupInstitutionIds": ["<id of another institution>"] }
```

- `autenticaClientId`: the clientId of the system's client in Autentica. Without it the
  system cannot send to groups (400). The same client id lets the system's portal read
  its users' inbox on `/me` (T6.3, ADR 0004): the person's token must have been issued to
  it (`azp`). Without it, `/me` answers 403 to the system.
- `groupInstitutionIds`: institutions **other than its own** whose groups the system may
  target. Empty by default: a system sends to groups of its own institution only. The list
  replaces the previous one; `[]` withdraws every grant.

## 4. Sending

```http
POST /notifications
Idempotency-Key: payment-received:GP-2026-0042

{
  "channels": ["inapp"],
  "recipient": { "group": { "role": "gestor", "institutionId": "<optional>" } },
  "template": { "key": "pagamento-recebido" },
  "variables": { "ref": "GP-2026-0042", "valor": 1500 }
}
```

- `role` is a client role of the calling system's own client: a system never names
  another system's client.
- `institutionId` defaults to the system's institution; another one needs a grant (else
  403).
- Groups take the `inapp` channel only, and nothing else in `recipient`. SMS and e-mail to
  groups are out of scope (no bulk sending).

The request stores the group, never its members, and answers 202. The worker then:

1. resolves the members: the people holding the role directly, plus the members of every
   group holding it and of all its subgroups; enabled accounts only; then only the people
   who belong to the institution (rule above). Every list is read to its last page;
2. writes one inbox item per member, in committed chunks. An interrupted run resumes where
   it stopped, and nobody gets the notification twice;
3. marks the delivery `delivered` and records how many people it reached
   (`recipients` in `GET /notifications/{id}`).

The members are resolved when the notification is delivered, not when it is requested;
someone given the role a few minutes earlier may be missed for up to
`GROUP_CACHE_SECONDS`.

| Delivery outcome                      | When                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `delivered`                           | at least one person got it; `recipients` says how many                                                        |
| `failed`, `GROUP_EMPTY`               | nobody of the institution holds the role                                                                      |
| `failed`, `GROUP_ROLE_NOT_FOUND`      | the system's client has no such role                                                                          |
| `failed`, `GROUP_CLIENT_NOT_FOUND`    | no client in the realm has the system's `autenticaClientId`                                                   |
| `failed`, `GROUPS_NOT_CONFIGURED`     | the worker has no `AUTENTICA_ADMIN_CLIENT_ID`                                                                 |
| retried, `GROUP_RESOLVER_UNAVAILABLE` | Keycloak could not be read (down, timeout, credentials refused); `failed` after `DELIVERY_INAPP_MAX_ATTEMPTS` |

## 5. Personal data

- The member list is never stored on the notification nor logged: the inbox items are the
  record of who received it. Logs name the role, the institution and the counts.
- The worker keeps the members' ids in memory for `GROUP_CACHE_SECONDS` at most.
- The per-recipient hourly limit (T4.2) does not apply to a group; the per-minute request
  limit does.
