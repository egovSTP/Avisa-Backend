# 0005. Status webhooks: recorded with the change, sent in order, signed with encrypted secrets

- Status: accepted
- Date: 2026-12-14

## Context

Every status change of a delivery must reach the calling system's webhook (T1.6), signed,
retried while the system is unreachable, and in order for one notification: GovPay must
never see "delivered" before "sent". The delivery workers publish changes on an in-process
event bus after the commit (T1.4), so a crash between the commit and a listener loses the
reaction. ADR 0002 puts every background job, webhook calls included, on pg-boss.

Each system needs its own signing secret, rotated without breaking its receiver, and the
admin dashboard must be able to create one and show it once (T5.2). Callback URLs come from
the calling systems, so Avisa must not be usable to reach its own network (SSRF).

## Decision

**Recorded with the change.** The state machine runs `inTransaction` hooks inside the
transaction of every applied change. The webhook recorder is one: it writes a
`webhook_dispatches` row (the notification's `callback_url`, else the system's
`webhook_url`) with the `delivery_events` row. No change commits without its webhook; late
updates that are not applied (`applied = false`) get none. The event bus stays for work that
may be lost (logs, metrics).

**Sent in order, on pg-boss.** One job per dispatch on the `webhook` queue, the job id being
the dispatch id, with pg-boss's retries, exponential back-off, expiry and the dead letter
queue `webhook-dead`. Ordering is a chain: only the oldest pending dispatch of a notification
has a job; when it finishes (succeeded or failed), the next one is queued in the same
transaction. Recording and finishing both take a per-notification advisory lock
(`pg_advisory_xact_lock`), so neither decides on stale information. A dispatch that fails
for good does not block the ones after it.

**Signed with encrypted secrets.** Avisa generates each secret (`whsec_` + 32 random bytes),
shows it once, and stores it in `system_webhook_secrets` encrypted with AES-256-GCM under
`WEBHOOK_SECRETS_KEY` (from the environment, a vault in production), bound to its system and
prefix. Every secret not yet expired signs: the header carries one `v1=` per secret, so
during a rotation the old secret keeps working for a grace period. The signature is
HMAC-SHA256 of `"<unix time>.<body>"`, and the receiver rejects stale timestamps.

**SSRF guard.** Before each call the host is resolved; the call is refused if any address is
not public, unless the host or address is on `WEBHOOK_ALLOWED_HOSTS`. The connection goes to
the address checked (no second lookup), redirects are not followed, and production accepts
https only.

## Consequences

- A webhook is never lost to a crash, and a notification's events arrive in order. The
  price is head-of-line blocking: while one event is being retried, the later events of the
  same notification wait. Other notifications are not affected.
- A system that is down for a long time leaves one retrying job per notification; each gives
  up after `WEBHOOK_MAX_ATTEMPTS` calls or `WEBHOOK_MAX_AGE_HOURS`.
- Losing `WEBHOOK_SECRETS_KEY` means issuing new secrets to every system. Rotating the key
  itself needs a re-encryption script (not built yet).
- The database no longer forces a secret when a system has a webhook URL (the old
  `webhook_secret_ref` column and its check are gone). A webhook of a system without a secret
  fails at once with `NO_WEBHOOK_SECRET`, never unsigned; the admin API (T4.1) should issue a
  secret when a webhook URL is set.
- The recorder takes an advisory lock inside the delivery transaction; it is held only until
  that transaction commits.
- Rejected: listening on the event bus (loses webhooks on a crash); a webhook dispatcher of
  our own polling `webhook_dispatches` (a second queue mechanism, against ADR 0002); pg-boss
  `singletonKey` per notification (does not keep the order once retries reorder the jobs);
  secrets as references to environment variables (every new system or rotation needs a
  deploy, and the dashboard could not create them).
