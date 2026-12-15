# 0008. Replaying failed deliveries

- Status: accepted; amends CLAUDE.md rule 3 ("delivered and failed are final")
- Date: 2026-12-15

## Context

A delivery gets `DELIVERY_*_MAX_ATTEMPTS` provider attempts with exponential back-off
(30 s doubling): five SMS attempts span about eight minutes. A Unitel or SMTP outage longer
than that fails every message sent during it, for good. Most State systems will not resend
on their own, so a citizen who should have had a payment code or an appointment reminder
gets nothing, and the operator who fixed the outage has no way to make up for it.

Rule 3 made `failed` final so that Avisa never reports or does something the provider did
not say. A replay must not weaken the guarantees that rule protects: nothing is sent twice
(rule 4), every change is recorded, and the system hears about it.

## Decision

An operator may put a failed delivery back in the queue (`failed -> queued`) with
`npm run deliveries:replay` (`node dist/cli/replay-deliveries.js` in the image). It is the
one exception to "failed is final", and only the state machine's `reopenIn()` makes it.

- **Only what the provider never took.** A delivery with a provider reference or an
  ambiguous attempt is never replayed: the provider may have the message. Neither is one
  whose content was purged, whose system is no longer active, or an e-mail to an address
  now suppressed. The state machine refuses the first case itself, whatever list it is
  handed.
- **Recorded.** The change is a `delivery_events` row of kind `replayed`, from `failed` to
  `queued`, whose detail names the operator and the reason ("replayed by joana: Unitel
  outage INC-123"). The earlier events stay; attempts start again from zero.
- **Reported.** Like any applied change, it records a status webhook in the same
  transaction: the system sees `failed`, then `queued`, then the new outcome.
- **Deliberate.** The CLI only shows what it would do unless given `--execute` and
  `--reason`; it filters by failure time, channel, error code and system, and replays at
  most `--limit` (500 by default, 5 000 at most) per run.
- **A fresh job.** The delivery's first job is still in pg-boss (failed, or in the dead
  letter queue), so the replay enqueues a new one, in the same transaction.
- A replay is not counted against the system's daily limits: the notification was accepted
  under them already. Its usage counts when the provider accepts it.

## Consequences

- An outage can be made good in minutes, from the runbook, without asking every system to
  resend; and the history shows exactly what was replayed, by whom and why.
- Systems must accept a `queued` webhook after `failed` for the same delivery
  (docs/webhooks.md). A system that treated `failed` as the end may resend on its own as
  well: its new request has a new idempotency key, so the citizen could get the message
  twice. Tell the systems before the first replay.
- Rejected: a new notification per failed delivery (the system's ids would no longer match
  and its webhooks would point at a notification it never asked for); no replay at all
  (every system would have to resend, and most will not).
