# Data model

The schema is [prisma/schema.prisma](../prisma/schema.prisma). Migrations are in
[prisma/migrations](../prisma/migrations). This page covers Phase 1: SMS and e-mail,
plus the columns that Phase 2 (in-app inbox) builds on.

## Diagram

```mermaid
erDiagram
    institutions ||--o{ systems : "has"
    systems ||--o{ system_api_keys : "authenticates with"
    systems ||--o{ system_webhook_secrets : "signs webhooks with"
    email_senders |o--o{ institutions : "default sender of"
    email_senders |o--o{ systems : "override for"
    email_senders |o--o| settings : "default for everyone"
    systems ||--o{ system_sms_senders : "may use"
    sms_senders ||--o{ system_sms_senders : "assigned to"
    system_sms_senders |o--o{ systems : "default of"
    systems ||--o{ templates : "owns"
    templates ||--|{ template_versions : "versions"
    systems ||--o{ notifications : "sends"
    template_versions |o--o{ notifications : "rendered from"
    notifications ||--o| notification_contents : "content (purged)"
    notifications ||--|{ deliveries : "one per channel"
    sms_senders |o--o{ deliveries : "sent from"
    email_senders |o--o{ deliveries : "sent from"
    deliveries ||--|{ delivery_events : "history"
    deliveries ||--o{ email_send_slots : "takes"
    delivery_events ||--o| webhook_dispatches : "reported by"
    notifications ||--o{ inbox_items : "in-app, one per person"
    systems ||--o{ inbox_items : "from"
    notifications ||--o{ webhook_dispatches : "in order of"
    webhook_dispatches ||--o{ webhook_attempts : "calls"
    systems ||--o{ usage_daily : "counted in"
    institutions ||--o{ usage_daily : "billed in"
    systems ||--o{ sms_usage_daily : "counted in"
    institutions ||--o{ sms_usage_daily : "billed in"
    sms_senders ||--o{ sms_usage_daily : "billed per account"
    systems ||--o| usage_pending : "still queued"
    templates |o--o{ templates : "copied from (base)"
    deliveries ||--o{ email_bounces : "bounced"
    email_bounces |o--o{ email_suppressions : "suppressed by"

    institutions {
        text id PK "Institutions API id"
        text name
        text acronym "not in the API yet"
        text status "active, or inactive once unlisted"
        text code_ug
        text ministry_name
        timestamptz synced_at
        uuid default_email_sender_id FK
    }
    systems {
        uuid id PK
        text name UK
        text display_name
        text institution_id FK
        text wso2_application_id UK "reference only"
        text wso2_client_id UK
        system_status status
        text webhook_url
        uuid default_sms_sender_id FK
        uuid email_sender_override_id FK
        text email_reply_to
        text email_logo_url "https, e-mail layout"
        int sms_daily_limit "null: LIMIT_* default"
        int email_daily_limit
        int requests_per_minute_limit
        int recipient_hourly_limit
        text autentica_client_id "Keycloak clientId (T6.2)"
        text_array group_institution_ids "granted for groups"
    }
    system_api_keys {
        uuid id PK
        uuid system_id FK
        text prefix UK "avisa_ + 8, not secret"
        text key_hash UK "SHA-256, never the key"
        text label
        timestamptz expires_at
        timestamptz last_used_at
        timestamptz revoked_at
    }
    system_webhook_secrets {
        uuid id PK
        uuid system_id FK
        text prefix UK "whsec_ + 8, not secret"
        bytea encrypted "AES-256-GCM, never in clear"
        timestamptz expires_at
    }
    sms_senders {
        uuid id PK
        text name UK "Sender ID at Unitel"
        boolean active
    }
    system_sms_senders {
        uuid system_id PK, FK
        uuid sms_sender_id PK, FK
    }
    email_senders {
        uuid id PK
        text address UK
        text display_name
        text credential_ref
        boolean active
    }
    templates {
        uuid id PK
        uuid system_id FK "null: base template"
        text key "unique per system, nulls equal"
        boolean active
        uuid based_on_template_id FK "base it was copied from"
        boolean high_priority
    }
    template_versions {
        uuid id PK
        uuid template_id FK
        uuid system_id FK
        int version "unique per template"
        jsonb variables
        text sms_text
        text email_subject
        text email_text
        text email_html
        text inapp_title
        text inapp_body
        text inapp_link
        timestamptz published_at "null: draft"
    }
    notifications {
        uuid id PK
        uuid system_id FK
        text idempotency_key "unique per system"
        text request_hash "SHA-256 of the request"
        text reference "the caller's own id"
        text recipient_phone "masked after the purge"
        text recipient_phone_hash "HMAC, set by the purge"
        text recipient_email "masked after the purge"
        text recipient_email_hash "HMAC, set by the purge"
        text recipient_user_id
        text recipient_group_client_id "group (T6.2), never members"
        text recipient_group_role
        text recipient_group_institution_id
        uuid template_version_id FK
        text callback_url
        boolean is_test "admin test send"
        text test_requested_by "Autentica sub"
        notification_origin origin "api or dashboard (T9.1)"
        text sent_by_sub "dashboard send: Autentica sub"
        text sent_by_name "their name then"
        boolean confidential "T9.2: one person, sealed"
        timestamptz created_at
    }
    notification_contents {
        uuid notification_id PK, FK
        jsonb variables
        text sms_text
        text email_subject
        text email_text
        text email_html
        text inapp_title
        text inapp_body
        text inapp_link
        bytea sealed "confidential: all of it, AES-256-GCM"
        text key_id "the key that sealed it"
        timestamptz purge_after
        timestamptz purged_at "content nulled"
    }
    inbox_items {
        uuid id PK
        text user_id "Autentica sub"
        uuid notification_id FK "unique with user_id"
        uuid system_id FK
        text title
        text body "null once purged"
        text link "https, INAPP_LINK_DOMAINS"
        text priority "normal | high"
        timestamptz created_at
        timestamptz read_at
        timestamptz deleted_at
        timestamptz purged_at
        boolean confidential "T9.2"
        bytea sealed "confidential: title, body, link"
        text key_id
        timestamptz opened_at "confidential: first opening"
    }
    deliveries {
        uuid id PK
        uuid notification_id FK
        channel channel "unique per notification"
        delivery_status status
        uuid sms_sender_id FK
        uuid email_sender_id FK
        text provider_reference
        bigint provider_serial "unique"
        int attempts
        smallint ambiguous_attempts
        timestamptz next_attempt_at "end of the confirmation window"
        text last_error
        smallint sms_parts
        timestamptz sent_at
        timestamptz delivered_at
        timestamptz failed_at
    }
    delivery_events {
        bigint id PK
        uuid delivery_id FK
        delivery_status from_status
        delivery_status to_status
        text provider_status
        text detail
        boolean applied
        delivery_event_kind kind "status_change | unconfirmed | replayed"
        timestamptz occurred_at
    }
    webhook_dispatches {
        uuid id PK
        bigint delivery_event_id FK, UK
        uuid notification_id FK
        text url
        webhook_status status
        int attempts
        smallint last_response_status
        timestamptz next_attempt_at
    }
    webhook_attempts {
        bigint id PK
        uuid dispatch_id FK
        int attempt
        smallint response_status
        text error
    }
    email_send_slots {
        bigint id PK
        text bucket
        timestamptz taken_at
        uuid delivery_id FK
        uuid job_id
    }
    email_rate_buckets {
        text bucket PK
        timestamptz cooldown_until
    }
    email_bounces {
        bigint id PK
        uuid delivery_id FK
        text address "lower case; masked after the purge"
        text address_hash "HMAC, set by the purge"
        bounce_action action
        text status "DSN, e.g. 5.1.1"
        text diagnostic "addresses masked; nulled by the purge"
        text source_key "SHA-256 of the report"
        timestamptz arrived_at
    }
    email_suppressions {
        text address PK "lower case"
        suppression_reason reason
        text status "5.x.x"
        bigint bounce_id FK
        timestamptz suppressed_at
        timestamptz removed_at
        text removed_by
    }
    usage_daily {
        date day PK
        uuid system_id PK, FK
        text institution_id PK, FK
        int emails
    }
    sms_usage_daily {
        date day PK
        uuid system_id PK, FK
        text institution_id PK, FK
        uuid sms_sender_id PK, FK
        int messages
        int parts
    }
    usage_pending {
        uuid system_id PK, FK
        int sms_parts
        int emails
    }
    admin_audit_log {
        bigint id PK
        timestamptz occurred_at
        text actor_sub "Autentica sub or cli:user"
        text actor_name "at the time; null for the CLI"
        text actor_profile
        text action "e.g. system.update"
        text target_type
        text target_id
        text institution_id
        jsonb diff "changed fields, never secrets"
        text request_id
    }
```

## Tables

| Table                    | One line                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `institutions`           | Read-only cache of the Institutions API (id, name, code UG, ministry, status, `synced_at`), refreshed daily and on demand (T4.1); an institution no longer listed becomes `inactive`. Plus the institution's default e-mail sender.                                                                                                                                                                                                                                                                                                                      |
| `systems`                | A State system allowed to send: institution, status, webhook, default senders, e-mail Reply-To and logo, its limits (T4.2; null for the `LIMIT_*` default), and its PDI application (reference).                                                                                                                                                                                                                                                                                                                                                         |
| `system_api_keys`        | The keys a system sends on the exposed API (ADR 0004): the SHA-256 hash only, a public prefix, label, expiry, last use, revocation.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `sms_senders`            | A Sender ID registered at Unitel, and whether it is active.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `system_sms_senders`     | Which SMS senders each system may use (many-to-many). A system's default SMS sender must be one of them.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `settings`               | One row of Avisa-wide settings changed by the admin API: the default e-mail sender (`noreply@avisa.gov.st` to start).                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `email_senders`          | A mailbox Avisa sends from, with the name of its SMTP credential. Used as an institution's default or a system's override.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `templates`              | A message template owned by one system, addressed by a key unique within that system; or, without a system, a ready-to-use base template (T3.3), read-only, copied into a system to be used (`based_on_template_id`). `high_priority` lets its e-mails use the reserved share of the hourly allowance (T3.2).                                                                                                                                                                                                                                            |
| `template_versions`      | An immutable version of a template: declared variables (with examples) and content per channel. Its channels are those with content. A draft until `published_at` is set; drafts are never sent.                                                                                                                                                                                                                                                                                                                                                         |
| `notifications`          | One accepted request: system, idempotency key and request hash, the caller's reference, recipient, template version, callback. `is_test`: a test send from the admin API, to the person who asked (`test_requested_by`), with no webhook. `origin`: `api` (a system, through the PDI) or `dashboard` (T9.1: a person sending on behalf of a system, `sent_by_sub` and `sent_by_name`; test sends too); a dashboard send gets no webhook. A group recipient (T6.2, inapp only) is stored as its Keycloak client, role and institution, never its members. |
| `notification_contents`  | The personal content of a notification (variables, rendered text per channel). The retention purge (T4.3) nulls it and sets `purged_at`; the row stays. A confidential notification (T9.2) keeps all of it in `sealed` (AES-256-GCM, key `key_id`) and nothing in clear, and is purged after `CONFIDENTIAL_RETENTION_DAYS`.                                                                                                                                                                                                                              |
| `deliveries`             | One channel of one notification: status, sender used, provider reference, the serial Avisa gives the provider (Unitel's SerialNo), attempts and ambiguous attempts, last error, SMS parts, timestamps. `recipient_count` (inapp only): the people whose inbox got it (T6.2).                                                                                                                                                                                                                                                                             |
| `delivery_events`        | Append-only history of every status change of a delivery, with the provider's raw status code; `applied = false` marks a late update that did not change the status. `kind = unconfirmed` records that the confirmation window ended with no proof (T2.3): the status stays, no webhook. `kind = replayed` records an operator's replay of a failed delivery, `failed → queued`, with who and why in `detail` (T4.4, ADR 0008). Never the message body.                                                                                                  |
| `system_webhook_secrets` | The secrets that sign a system's webhooks (T1.6, ADR 0005): encrypted with AES-256-GCM, a public prefix, expiry. Two sign at once during a rotation.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `webhook_dispatches`     | The webhook that reports one applied delivery event to its system, written with the event: status, attempts, last response code. Sent in order per notification.                                                                                                                                                                                                                                                                                                                                                                                         |
| `webhook_attempts`       | Append-only: one row per HTTP call of a webhook, with its response status or error code. Never the response body.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `email_bounces`          | Append-only: each DSN (bounce report, RFC 3464) the bounce job matched to an e-mail delivery (T3.3): recipient address, action, status, the remote server's words with addresses masked, and a hash of the report so it is recorded once.                                                                                                                                                                                                                                                                                                                |
| `email_suppressions`     | Addresses Avisa no longer sends e-mail to (T3.3), one row per address: why (5.1.x, or repeated hard bounces), the bounce, and its removal by an admin (`removed_at`, `removed_by`).                                                                                                                                                                                                                                                                                                                                                                      |
| `email_send_slots`       | One row per e-mail send attempt that took a slot of a bucket's hourly allowance (T3.2); counted over a sliding hour by `taken_at`, deleted when released. Removed with its delivery.                                                                                                                                                                                                                                                                                                                                                                     |
| `email_rate_buckets`     | The cooldown (`cooldown_until`) of one e-mail bucket, set when the provider refuses for rate reasons.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `usage_daily`            | E-mails accepted by the SMTP server per system and institution per day (UTC), for limits and billing, counted in the transaction that moves the delivery to `sent`.                                                                                                                                                                                                                                                                                                                                                                                      |
| `usage_pending`          | Per system, the SMS parts and e-mails accepted but still `queued`, which the daily limits add to the day's counters (T4.2). Kept by the trigger `usage_pending_track` on `deliveries`; `avisa_app` only reads it.                                                                                                                                                                                                                                                                                                                                        |
| `sms_usage_daily`        | SMS (messages and parts) accepted by Unitel per day (UTC), system, institution and Sender ID (one Unitel account each), counted in the transaction that moves the delivery to `sent`.                                                                                                                                                                                                                                                                                                                                                                    |
| `user_sessions`          | A person's Avisa-Frontend session (ADR 0006): SHA-256 of the cookie, identity and roles read at login, Keycloak `sid`, the ID token (logout hint only). No access or refresh token.                                                                                                                                                                                                                                                                                                                                                                      |
| `admin_audit_log`        | Append-only: one row per admin write (T4.1), in the write's transaction: who (Autentica `sub` or `cli:<user>`, their name at the time, profile), what (`action`, target, institution), the changed fields (`diff`; never a secret or message body) and the request id.                                                                                                                                                                                                                                                                                   |
| `inbox_items`            | A person's in-app inbox (T6.1): one item per notification and person, written by the inapp channel in the transaction that marks its delivery `delivered`; for a group (T6.2), in chunks that commit before it (ADR 0010). A copy of the in-app content (title, body, link), the template's priority, read and deleted dates. The retention purge empties it (title `Notificação expirada`); the row stays. A confidential item (T9.2) has its title, body and link only in `sealed`; `opened_at` records its owner's first opening.                     |
| `seen_logout_tokens`     | The `jti` of each accepted back-channel logout token, until it expires, so a replay is refused (ADR 0006).                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `people_lookups`         | One row per lookup of a person by e-mail in the dashboard (T9.1): who asked and when, for the hourly limit per person (`PEOPLE_LOOKUP_HOURLY_LIMIT`). Never the address looked up. A person's rows older than an hour are deleted when they look again.                                                                                                                                                                                                                                                                                                  |

## Rules the database enforces

Some of these come from Prisma. The others are hand-written SQL at the end of the
migration, because Prisma cannot express them.

- **Idempotency:** `notifications (system_id, idempotency_key)` is unique. A second insert with
  the same key for the same system fails. The API then returns the original notification
  when `request_hash` (SHA-256 of the normalised request) matches, and answers 409 when not.
- **Ownership:** a notification can only use a template version of its own system. Composite
  foreign keys on `(template_version_id, system_id)` and `(template_id, system_id)` enforce this.
  A system's default SMS sender must be assigned to it: a foreign key to `system_sms_senders`.
- **One delivery per channel:** `deliveries (notification_id, channel)` is unique.
- **Group recipients (T6.2):** the three `recipient_group_*` columns are set together or not
  at all, and a group stands alone (no phone, e-mail or user id). `recipient_count` is only
  on inapp deliveries. `group_institution_ids` has no blanks and never the system's own
  institution; `autentica_client_id` is visible ASCII.
- **Delivery status:** each status has its timestamp (`sent` has `sent_at`, and so on). Sender and
  SMS-part columns are only filled on their own channel, and an SMS delivery has its sender
  (`NOT VALID`: checked on new and updated rows). A delivery event must change the status,
  and a delivery's first event is `queued`.
- **Formats:** recipient phone in E.164 (`+2399912345`); e-mail addresses in lower case; at
  least one recipient; an idempotency key of 1 to 255 characters (the API accepts 8 to 128); a
  request hash of 64 hex characters; a reference of 1 to 128 characters; a system `name` is a
  lower-case slug; a system's e-mail Reply-To is in lower case; an API key hash is 64 hex
  characters and its prefix is `avisa_` plus 8 characters; a webhook secret's prefix is
  `whsec_` plus 8 characters, and its ciphertext is longer than its IV and tag.
- **Template versions:** at least one channel. E-mail has a subject and a text or HTML body;
  in-app has a body. A version has its template's system (`NULL` for a base template;
  trigger `template_versions_check`), and `published_at`, once set, never changes.
- **Base templates (T3.3):** one per key (`UNIQUE NULLS NOT DISTINCT (system_id, key)`); a
  base template is not a copy; `based_on_template_id` points at a base template; a template
  never changes system (trigger `templates_check_owner`). Row-level security lets
  `avisa_app` read every template but write only those of a system: base templates change
  only through migrations. They cannot be sent: no system's id matches their `NULL`.
- **Usage:** counters and limits are never negative. `usage_pending` follows every insert,
  status change and delete of a delivery (trigger `usage_pending_track`): an SMS adds its
  parts and an e-mail one while `queued`.
- **Admin audit:** a profile of `admin`, `institution-manager` or `cli`; an action like
  `system.update` (lower case, dotted); `diff` a JSON object. A test send has its
  requester, and only a test send has one.
- **Origin (T9.1):** a test send is a dashboard one (`notifications_test_origin`); a
  dashboard send that is not a test has its sender (`sent_by_sub`), and only it has one
  (`notifications_sent_by`); a name only beside a sender.
- **Bounces and suppressions:** addresses in lower case; DSN status `n.n.n` (`5.n.n` for a
  suppression); a diagnostic of at most 500 characters; a report recorded once per delivery
  (`source_key`, `delivery_id`); `removed_at` and `removed_by` together.
- **Retention (T4.3):** a phone number is E.164, or, once purged, its masked form (`23***45`)
  with its hash; a hash (64 hex) only beside a masked phone or address; a purged content
  row (`purged_at` set) holds no content.

Each foreign key is `ON DELETE RESTRICT`, except content: deleting a notification would also
delete its `notification_contents`. Nothing is deleted but sender assignments, sessions and
seen logout tokens; personal data is purged in place instead (below). A system is retired, a
sender deactivated, an API key revoked and a webhook secret expired instead.

## Privileges

Migrations run as `avisa_migrator`, which owns every table. The API and the workers connect as
`avisa_app`. The database's default privileges
([infra/postgres/sql/database-setup.sql](../infra/postgres/sql/database-setup.sql)) give
`avisa_app` full data access to new tables. Each migration then narrows that to what each
table needs:

| Table                                                                  | `avisa_app` may                |
| ---------------------------------------------------------------------- | ------------------------------ |
| `institutions`, `systems`, `sms_senders`, `email_senders`, `templates` | SELECT, INSERT, UPDATE         |
| `system_api_keys`, `system_webhook_secrets`                            | SELECT, INSERT, UPDATE         |
| `system_sms_senders`                                                   | SELECT, INSERT, DELETE         |
| `settings`                                                             | SELECT, UPDATE                 |
| `template_versions`, `notifications`, `delivery_events`                | SELECT, INSERT                 |
| `template_versions` (column `published_at` only)                       | UPDATE                         |
| `webhook_attempts`, `email_bounces`, `admin_audit_log`                 | SELECT, INSERT                 |
| `email_suppressions`                                                   | SELECT, INSERT, UPDATE         |
| `notification_contents`, `email_send_slots`                            | SELECT, INSERT, DELETE         |
| `email_rate_buckets`                                                   | SELECT, INSERT, UPDATE         |
| `retention_purge_due()`, `retention_purge_apply()` (SECURITY DEFINER)  | EXECUTE                        |
| `inbox_items`                                                          | SELECT, INSERT                 |
| `inbox_items` (columns `read_at`, `deleted_at`, `opened_at` only)      | UPDATE                         |
| `user_sessions`                                                        | SELECT, INSERT, UPDATE, DELETE |
| `seen_logout_tokens`, `people_lookups`                                 | SELECT, INSERT, DELETE         |
| `deliveries`, `webhook_dispatches`, `usage_daily`, `sms_usage_daily`   | SELECT, INSERT, UPDATE         |
| `usage_pending` (written by its trigger, SECURITY DEFINER)             | SELECT                         |
| `_prisma_migrations`                                                   | nothing                        |

The `pgboss` schema (the job queue, ADR 0002) is installed by a migration as well, from
pg-boss's own SQL (`npm run pgboss:sql`). `avisa_app` has USAGE on it, data privileges on its
tables and EXECUTE on its functions, from the default privileges.
Its queues, also created by migrations, are `deliver-sms`, `deliver-email` and
`deliver-inapp` (one job per delivery, the job id is the delivery id, except the successor of
an e-mail job refused for the hourly cap, which has a fresh id: T3.2) and their dead
letter queue `deliver-dead`, and `webhook` (one job per webhook dispatch, the job id is the
dispatch id) with its dead letter queue `webhook-dead`, `institutions-sync` (the daily
Institutions API refresh, scheduled by the worker with `INSTITUTION_SYNC_CRON`) and
`retention-purge` (the daily purge, scheduled with `RETENTION_PURGE_CRON`). Their retry and expiry settings are
set by the worker at start-up from its configuration.

`avisa_app` cannot create, alter or drop anything. The integration test
[migrations.int.test.ts](../tests/integration/migrations.int.test.ts) checks this matrix
exactly.

## Personal data and retention

The whole picture (what is kept, why, for how long, who sees it, and how to answer a data
subject request) is in [data-protection.md](data-protection.md). In the schema:

- Message content lives only in `notification_contents`: the variables and the rendered
  text of each channel. Once `purge_after` (creation + `CONTENT_RETENTION_DAYS`) has
  passed, the worker's retention purge (T4.3) nulls it and sets `purged_at`. In the same
  transaction it replaces the recipient's phone and e-mail in `notifications` with their
  masked forms and an HMAC-SHA256 under `RECIPIENT_HASH_KEY`, and does the same to the
  address of the notification's bounces, whose diagnostic it nulls. Notifications,
  deliveries, events, webhook calls and usage counters stay.
- `avisa_app` cannot update `notifications` or `email_bounces`: the purge goes through two
  SECURITY DEFINER functions, `retention_purge_due(batch_size)` (locks a batch, `SKIP
LOCKED`) and `retention_purge_apply(ids, phone_hashes, email_hashes)` (touches only rows
  that are due). The hash key stays in the worker.
- `recipient_user_id` (an Autentica id, opaque) stays: the person's inbox needs it.
- `inbox_items` holds a copy of the in-app content. `retention_purge_apply` purges it with
  its notification's content: title `Notificação expirada`, body and link nulled,
  `purged_at` set; read state and dates stay. It first locks the notification's in-app
  deliveries still queued, so an item being written meanwhile is purged too.
- `email_suppressions` keeps the suppressed address, to refuse it, until an admin removes it.
- `last_error`, `detail` and `provider_status` hold codes and short reasons, never a message
  body or a recipient. SMTP credentials are stored only as references (the name of a vault
  key or environment variable). Webhook secrets are stored encrypted with
  `WEBHOOK_SECRETS_KEY`, which lives outside the database (ADR 0005).
- Webhooks carry ids, statuses and error codes only: no content and no recipient. pg-boss
  jobs carry ids only, and keep only a redacted message of a failure.
- `sent_by_sub` and `sent_by_name` (T9.1) say which public servant sent a notification
  from the dashboard: they stay with the delivery record, as the audit log's `actor_sub`
  and `actor_name` do. `people_lookups` holds who looked a person up and when, never the address, for an
  hour.
- `user_sessions` holds a signed-in person's name, e-mail and roles for as long as the
  session lives: it is deleted at logout, on back-channel logout, or after the idle or
  absolute timeout (the API purges expired rows every 15 minutes).

## Indexes for the known lookups

| Lookup                                                    | Index                                                                                            |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| A system's notifications, newest first                    | `notifications (system_id, created_at DESC)`                                                     |
| A recipient's notifications in the last hour (T4.2)       | `notifications (system_id, recipient_phone \| recipient_email \| recipient_user_id, created_at)` |
| Repeated request (idempotency)                            | unique `notifications (system_id, idempotency_key)`                                              |
| Deliveries due for a retry, or waiting too long for proof | `deliveries (status, next_attempt_at)`                                                           |
| A delivery report from a provider                         | `deliveries (channel, provider_reference)`                                                       |
| A delivery's history                                      | `delivery_events (delivery_id, id)`                                                              |
| Webhooks due for a retry                                  | `webhook_dispatches (status, next_attempt_at)`                                                   |
| A notification's next webhook, in order                   | `webhook_dispatches (notification_id, delivery_event_id)`                                        |
| Content due for the purge, not yet purged                 | `notification_contents (purged_at, purge_after)`                                                 |
| A recipient's notifications after the purge (by hash)     | `notifications (recipient_phone_hash)`, `(recipient_email_hash)`                                 |
| Usage of an institution or a system over a period         | `usage_daily (institution_id, day)`, `(system_id, day)`                                          |
| SMS usage of an institution, system or Sender ID          | `sms_usage_daily (institution_id, day)`, `(system_id, day)`, `(sms_sender_id, day)`              |
| A person's inbox, newest first                            | `inbox_items (user_id, created_at DESC, id DESC)`                                                |
| A person's unread count, by system (index-only scan)      | `inbox_items (user_id, read_at, deleted_at, system_id)`                                          |
| A person's inbox from one system                          | `inbox_items (user_id, system_id, created_at DESC)`                                              |

## Phase 2 and later

- `channel` already includes `inapp` and `push`. The inbox (`inbox_items`) exists since
  T6.1; groups of recipients come with T6.2. The device registrations for `push` come in
  Phase 3.

## Changing the schema

1. Edit `prisma/schema.prisma`.
2. `npm run db:migrate:dev -- --name <what> --create-only` (needs `MIGRATION_DATABASE_URL`
   and `SHADOW_DATABASE_URL`, see `.env.example`).
3. Add to the new `migration.sql` what Prisma cannot express: CHECK constraints and the
   privileges of `avisa_app` on every new table (`REVOKE ALL` and then the grants it needs).
   Then update the privilege matrix in `migrations.int.test.ts` and on this page.
4. `npm run db:migrate:dev` applies it locally; `npm run test:integration` checks that it
   applies on an empty database, that it matches the schema, and that the privileges are right.
