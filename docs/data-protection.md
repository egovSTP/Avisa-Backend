# Data protection

What personal data Avisa holds, why, for how long and who can see it; how it is masked; how
the retention purge works; and how to answer a person who asks what Avisa sent them.

Avisa delivers messages on behalf of the State systems that call it. The institution that
owns a system decides what it sends and to whom. INIC runs Avisa and keeps the data only for
as long as delivering, proving delivery and billing need it.

## Open decisions

- **Retention period.** `CONTENT_RETENTION_DAYS` defaults to **90 days**. This is
  provisional: the period still has to be decided with the institutions (and the data
  protection authority, if it applies). Changing it applies to new notifications only:
  each notification gets its purge date when it is created.
- **Log retention** is set by the platform that collects stdout, not by Avisa. Logs hold
  no personal data in clear (below), but their retention still has to be decided.
- **The bounces mailbox.** The bounce job moves each report to a `processed` or `ignored`
  folder and deletes nothing. Those reports hold full addresses and often the headers of the
  original message. The mailbox needs its own retention rule (on the mail server, for
  example: delete after `CONTENT_RETENTION_DAYS`).

## Data inventory

"Kept" means for the life of the delivery record: Avisa deletes no delivery record.

| Data                                                                                          | Where                                                                     | Purpose                                                                                     | Retention                                                                                                         | Who can see it                                                                                  |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Message content: template variables, SMS text, e-mail subject, text and HTML, in-app message  | `notification_contents`                                                   | Render and send the message, and send it again on a retry                                   | Until the purge date (creation + `CONTENT_RETENTION_DAYS`), then nulled                                           | The workers. Not the API: a system reads back statuses, never content                           |
| In-app message as shown in the person's inbox: title, body, link (T6.1)                       | `inbox_items`                                                             | Show the person their notifications                                                         | Until the purge date of its notification, then replaced by the placeholder `Notificação expirada`                 | The person (their own inbox, T6.3), the workers                                                 |
| Confidential message (T9.2): its whole content, and its inbox item's title, body and link     | `notification_contents.sealed`, `inbox_items.sealed`                      | Show the message to its one person, in their inbox                                          | AES-256-GCM, never in clear. Until creation + `CONFIDENTIAL_RETENTION_DAYS` (30), read or not, then nulled        | The person (`GET /me/notifications/{id}`, on Avisa-Frontend only), the workers                  |
| Recipient's phone number and e-mail address                                                   | `notifications.recipient_phone`, `recipient_email`                        | Deliver; the per-recipient limit (T4.2)                                                     | In clear until the purge date; then the masked form (`23***45`, `j***@example.org`), kept                         | The workers. INIC support, through the database or `recipients:lookup`. Not returned by the API |
| Recipient hashes                                                                              | `notifications.recipient_phone_hash`, `recipient_email_hash`              | Answer "was something sent to this number?" after the purge                                 | Set by the purge, kept                                                                                            | Only usable with `RECIPIENT_HASH_KEY` (the worker and the lookup command)                       |
| Recipient's Autentica user id                                                                 | `notifications.recipient_user_id`                                         | The person's own inbox (Phase 2)                                                            | Kept: an opaque id, not contact data                                                                              | The person (their own inbox), the workers                                                       |
| The caller's reference, callback URL, idempotency key                                         | `notifications`                                                           | Let the system match Avisa's answers and webhooks to its own records; de-duplicate requests | Kept                                                                                                              | The system that sent it (its own notifications only), INIC support                              |
| Request hash                                                                                  | `notifications.request_hash`                                              | Refuse a repeated idempotency key with a different request (409)                            | Kept                                                                                                              | Nobody can read it back: a SHA-256 of the whole request                                         |
| Delivery record: channel, status, timestamps, sender, provider reference, attempts, SMS parts | `deliveries`, `delivery_events`                                           | Prove what was sent and what the provider reported; billing                                 | Kept                                                                                                              | The system (its own, `GET /notifications/{id}` and webhooks), admins                            |
| Error codes and short reasons                                                                 | `deliveries.last_error`, `delivery_events.detail`, `webhook_*.last_error` | Support and monitoring                                                                      | Kept                                                                                                              | Admins, the system (its own). Never a body or a recipient                                       |
| Bounce reports: address, status, remote server's reply                                        | `email_bounces`                                                           | Fail the e-mail; count hard bounces per address (T3.3)                                      | Address in clear and diagnostic until the notification's purge; then address masked and hashed, diagnostic nulled | INIC support (database)                                                                         |
| Suppressed e-mail addresses                                                                   | `email_suppressions`                                                      | Stop sending to an address that does not exist or refuses mail                              | Until an admin removes it; the row stays, marked removed                                                          | Admins: the list shows addresses masked; one is found by its whole address                      |
| Webhook calls: URL, status, response code                                                     | `webhook_dispatches`, `webhook_attempts`                                  | Deliver status changes to the system, with retries                                          | Kept                                                                                                              | Admins. The payload has ids, statuses and error codes only                                      |
| Usage counters                                                                                | `usage_daily`, `sms_usage_daily`, `usage_pending`                         | Limits and billing per institution                                                          | Kept                                                                                                              | Admins; institution managers for their own institution                                          |
| Signed-in person: name, e-mail, roles, institution, ID token                                  | `user_sessions`                                                           | The Avisa-Frontend session (ADR 0006)                                                       | Until logout, back-channel logout or timeout; expired rows are deleted every 15 minutes                           | Avisa itself                                                                                    |
| Who changed what in the admin API (sub and name), and who asked for a test send               | `admin_audit_log`, `notifications.test_requested_by`                      | Accountability                                                                              | Kept                                                                                                              | Admins; managers for their own institution. A citizen's address in a diff is masked             |
| Queue jobs                                                                                    | `pgboss.job`                                                              | Deliveries, webhooks and scheduled jobs                                                     | pg-boss deletes finished jobs after 7 days (its default)                                                          | Operators. Jobs hold ids only; a failure keeps only a redacted name, code and message           |
| Logs                                                                                          | stdout                                                                    | Operations and monitoring                                                                   | Set by the log platform (open decision)                                                                           | Operators. No phone number, address, content or secret in clear (below)                         |
| Copies at the providers                                                                       | Unitel, the SMTP server, the recipient's mail server                      | Delivery                                                                                    | The provider's own retention                                                                                      | The provider                                                                                    |

Systems should not put personal data in `reference` or in their callback URL: both are kept,
and Avisa cannot tell them apart from an ordinary id.

## Masking rules

One set of rules ([src/logging/redact.ts](../src/logging/redact.ts)). The same masks are
written in SQL for the purge (`retention_mask_phone`, `retention_mask_email`), and a test
keeps the two equal.

- **Phone number:** the first two and last two digits: `+2399912345` becomes `23***45`;
  four digits or fewer become `***`.
- **E-mail address:** the first character of the local part and the whole domain:
  `joana.silva@example.org` becomes `j***@example.org`.

Where they apply:

- **Every log line.** Every string field is scanned: phone numbers (7 to 15 digits, by
  shape) and e-mail addresses are masked wherever they appear, in a message, a query string
  or a provider's reply. These fields are replaced whole, at any depth:
  - message content: `body`, `text`, `html`, `variables`;
  - credentials: `Authorization`, `X-API-Key`, `X-JWT-Assertion`, `X-PDI-Gateway-Secret`,
    `Cookie`, `Set-Cookie`.

  Request bodies are never logged. A request refused by validation logs the failing fields'
  names, not their values.

- **PostgreSQL errors.** A logged database error loses `detail`, `where` and
  `internalQuery`: a CHECK violation's detail quotes the whole row ("Failing row contains
  (...)"), message text included, which no pattern can mask. Its code, constraint, table and
  column stay.
- **Failed jobs.** pg-boss stores what a job's handler throws in `pgboss.job.output`. Every
  handler is wrapped ([src/queue/job-errors.ts](../src/queue/job-errors.ts)), so pg-boss
  only ever sees the error's name, its code and its masked message and stack: never a
  cause, a database error's detail or any other field.
- **Errors shown to callers** (problem+json) are written in pt-PT by Avisa and carry no
  content. Unexpected errors show only the request id (in production).
- **Stored data:** the purge (below), the audit log's diffs, the suppression list as the
  admin API shows it, and the output of `recipients:lookup`.
- **Secrets** are never logged: API keys only by their prefix, webhook secrets only by
  theirs. Provider passwords and tokens are never logged at all.

[tests/integration/log-leak.int.test.ts](../tests/integration/log-leak.int.test.ts) runs a
full flow with the real logger writing to memory: a system's request over HTTP, its
repeat, a refused request, SMS through the Unitel simulator, e-mail through Mailpit, the
webhooks with a retry, and the purge. It then checks that no phone number, address,
message text, subject, API key, webhook secret or provider credential appears in any log
line, in any case or spacing. It also checks that the pg-boss jobs hold ids only.

## Confidential messages

A person with the admin or manager profile can mark a dashboard send confidential (T9.2,
[ADR 0011](adr/0011-dashboard-sends-and-confidential-messages.md)). It goes to one
Autentica person, and its content is only ever readable in their inbox.

- **Encrypted at rest.** Its whole content (variables, title, body, link, and the notice
  below) is sealed with AES-256-GCM under `CONTENT_ENCRYPTION_KEY` before it is written:
  `notification_contents.sealed`, with the key's id in `key_id`, and every clear column
  null (a CHECK enforces it). The worker opens it under the delivery's lock, hands each
  channel only its own part, and seals the inbox item again (`inbox_items.sealed`). Each
  ciphertext is bound to its row (the notification, or the notification and the person):
  copied elsewhere, it does not open. The key never reaches the database, so dumps and
  backups hold only ciphertext.
- **SMS and e-mail carry a fixed notice**, never the content: "Tem uma nova mensagem de
  <sistema>. Entre no Avisa para a ler." and a plain link to the inbox page
  (`FRONTEND_URL` + `INBOX_PAGE_PATH`), with no token in it. The e-mail goes to the address
  Autentica holds for the person, read through the Keycloak Admin client when the send is
  accepted, never to one typed in the dashboard.
- **Listed without content.** `/me/notifications` and the stream show it as "Mensagem
  confidencial de <sistema>", without body or link. Only `GET /me/notifications/{id}`
  gives the content, to the person themself on Avisa-Frontend (never to a State portal,
  which reads on the person's behalf); the first opening is recorded (`opened_at`). It is
  never shown in the dashboard, as no content is.
- **Purged sooner.** Its `purge_after` is creation + `CONFIDENTIAL_RETENTION_DAYS`
  (default 30, never more than `CONTENT_RETENTION_DAYS`), read or not. The purge nulls the
  ciphertext and its key id, and masks the recipient, as for any notification; the inbox
  item stays, empty, listed as "Mensagem expirada". A message not opened in time is gone.
- **Logs** never hold the content, opened or sealed: only ids, the key's id and counts.
  [tests/integration/confidential.int.test.ts](../tests/integration/confidential.int.test.ts)
  sends, delivers, reads and purges a confidential message, and checks that none of its
  words appears in any table (as text, bytea included) or log line.

### The content key and its rotation

`CONTENT_ENCRYPTION_KEY` is 32 random bytes in base64 (`openssl rand -base64 32`), set on
the API (to seal) and the worker (to open and deliver), and kept in the vault in production.
Its id is derived from it (16 hex characters, logged at start-up), so there is nothing else
to configure. Without it, a confidential send is refused (503) and a confidential delivery
is retried, then failed with `CONTENT_KEY_UNAVAILABLE` (an operator can replay it once the
key is back, ADR 0008).

**Back it up.** Losing it loses every confidential message not yet purged: their
ciphertext can never be opened again.

**Rotating it** (every year, or at once if it may have leaked):

1. Generate the new key: `openssl rand -base64 32`, and store it in the vault.
2. On the API and the worker, set `CONTENT_ENCRYPTION_KEY` to the new key and add the old
   one to `CONTENT_ENCRYPTION_PREVIOUS_KEYS` (comma-separated, if there are several).
   Restart both; the start-up log shows the new `keyId` and the old one in
   `previousKeyIds`. Update the worker before or with the API, so it can open what the API
   seals with the new key.
3. From then on new messages are sealed with the new key; older rows name the old key in
   `key_id` and still open with it.
4. After `CONFIDENTIAL_RETENTION_DAYS` + 1 days, every row sealed with the old key has been
   purged. Check that none is left:

   ```sql
   SELECT key_id, count(*) FROM notification_contents WHERE sealed IS NOT NULL GROUP BY 1;
   SELECT key_id, count(*) FROM inbox_items WHERE sealed IS NOT NULL GROUP BY 1;
   ```

   Then remove the old key from `CONTENT_ENCRYPTION_PREVIOUS_KEYS`, restart, and destroy
   it in the vault.

Rows are not re-encrypted: they all expire within the retention, so the old key only has
to be kept that long. Removing a key too early makes its rows unreadable (an opening
answers 503 and logs `alert: content-key`; a queued delivery fails). If the old key leaked,
whoever has it and a copy of the database (or a backup) can read the messages sealed with
it until they are purged: rotate at once, and consider purging them early (as for an
erasure request, below).

Backups taken before a purge hold the ciphertext; once the old key is destroyed, they no
longer give it back.

## The retention purge

A pg-boss job in the worker ([src/modules/retention/purge.ts](../src/modules/retention/purge.ts),
[src/queue/retention-purge-worker.ts](../src/queue/retention-purge-worker.ts)).

- **When:** daily at `RETENTION_PURGE_CRON` (UTC; 03:30 by default, off-peak). The
  `retention-purge` queue runs one job at a time.
- **What is due:** a notification whose `notification_contents.purge_after` has passed.
  The date is set when the notification is created: `CONTENT_RETENTION_DAYS` after
  (`CONFIDENTIAL_RETENTION_DAYS` for a confidential message).
- **What it does,** for each due notification, in one transaction per batch:
  1. nulls the content: variables, SMS text, e-mail subject, text and HTML, in-app title,
     body and link, and a confidential message's ciphertext and key id; sets `purged_at`;
  2. replaces the phone number and the e-mail address with their masked forms, and stores
     an HMAC-SHA256 of each, keyed with `RECIPIENT_HASH_KEY`;
  3. for the notification's bounces, nulls the diagnostic and masks and hashes the address;
  4. for its inbox items (T6.1), replaces the title with `Notificação expirada` and nulls
     the body and the link; the person still sees that something came, and when. A
     confidential item loses its sealed content and keeps no title (shown as "Mensagem
     expirada").

  Deliveries, events, webhooks and usage counters are not touched. A delivery still queued
  when its content is purged fails with `CONTENT_PURGED`.

- **Batches:** `RETENTION_PURGE_BATCH_SIZE` notifications per transaction (500 by default),
  oldest first, locked with `SKIP LOCKED`, so two workers never take the same rows.
- **Resumable:** each batch commits on its own. A run stops when nothing is due, on
  shutdown, or after 50 minutes. Whatever it did stays done, and the next run carries on.
  A failed run is retried twice, ten minutes apart.
- **Idempotent:** a purged row is never due again, so a second run changes nothing.
- **Logged:** counts only (`notifications`, `bounces`, `batches`, `complete`, `durationMs`).
  A run that stops before the end logs a warning; a failure logs an error with
  `alert: retention-purge`.
- **Privileges:** `avisa_app` still cannot update `notifications` or `email_bounces`. The
  purge goes through two SECURITY DEFINER functions:
  - `retention_purge_due` locks a batch;
  - `retention_purge_apply` writes the masks and hashes, and touches only rows that are due.

  The worker computes the hashes, so the key never reaches the database.

### The hash key

`RECIPIENT_HASH_KEY` is 32 random bytes in base64 (`openssl rand -base64 32`). It is set on
the worker and wherever the lookup command runs, and kept in the vault in production.

- **Why keyed:** a São Tomé and Príncipe mobile number has seven digits. An unkeyed hash of
  every possible number takes seconds to compute, so it would hide nothing. With the key
  outside the database, the database alone does not give the numbers back.
- **Without the key** the worker does not schedule the purge, and logs an error with
  `alert: retention-purge` at start-up. Content is then kept past its date until the key is
  set; nothing is lost, and the next run catches up.
- **Never change it.** Hashes already stored could no longer be matched, and the numbers
  they came from are gone. If the key leaks, the hashes of numbers can be reversed. Treat
  it like the webhook secrets key.

### Backups

The nightly backup (T4.4, [runbook.md](runbook.md#backups)) is a full `pg_dump`: it holds
the content and recipients of every notification not yet purged on that night. A purge
therefore reaches the backups only when the dumps taken before it rotate out
(`BACKUP_KEEP_DAYS`, 14 by default, on `db` and off-site). Content is gone from every copy
at most `CONTENT_RETENTION_DAYS` + `BACKUP_KEEP_DAYS` after a notification was created.

- Dumps are root-only on `db`; the off-site copy is encrypted to `BACKUP_GPG_RECIPIENT`
  when set (set it in production).
- An erasure request is applied to the live database; restored backups are older, so after
  a restore, re-apply the erasures made since the dump's date.
- The restore test restores into a scratch database and drops it at once; it prints row
  counts only.

## Answering a data subject request

A person asks what Avisa sent them, or asks for it to be erased. Check their identity
outside Avisa first: the request goes through INIC or through the institution that sent
the messages.

### What was sent to me?

Run the lookup with the worker's configuration (`DATABASE_URL`, `RECIPIENT_HASH_KEY`):

```sh
npm run recipients:lookup -- --phone "991 2345"
npm run recipients:lookup -- --email joana.silva@example.org
# in the container image: node dist/cli/recipient-lookup.js --phone ...
```

It lists every notification to that recipient, newest first, whether purged or not:

- the date and the system and institution that sent it;
- each channel and its status;
- whether the content is still kept;
- the notification id.

It never prints content, and prints the recipient masked. Without the key it finds only
notifications not purged yet, and says so.

- **Before the purge date,** the content is still in `notification_contents`. Read it with
  the notification id, as an operator with database access, and send it only to the
  person.
- **After the purge date,** only the facts above remain. Avisa can no longer say what the
  message said; the institution that sent it may still know.

### Please erase my data

- **Content and contact details:** these go at the purge date anyway. To purge earlier,
  bring the person's notifications forward as `avisa_migrator`; the next run (or a job put
  on `retention-purge` by hand) purges them:

  ```sql
  UPDATE notification_contents SET purge_after = now()
   WHERE notification_id IN ('<id from the lookup>', ...);
  ```

  `avisa_app` cannot change `purge_after`, on purpose.

- **The delivery record** (dates, statuses, the masked recipient and its hash) is kept as
  proof of what Avisa did on a system's behalf. The hash identifies the person only to
  someone who already has their number and the key.
- **Suppression list:** if the person's address is suppressed and they want e-mails again,
  an admin removes it (`/admin/email-suppressions`). The row stays, marked removed.

### Stop sending me messages

Avisa sends what the State systems ask it to send. Opting out of a service's messages is a
matter for the institution that owns the system. Avisa itself stops e-mailing an address
only when it bounces (the suppression list).
