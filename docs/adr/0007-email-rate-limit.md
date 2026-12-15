# 0007. Hourly e-mail rate: a gate before the fetch, a sliding window, a priority reserve

- Status: accepted
- Date: 2026-12-14

## Context

Avisa sends e-mail through INIC's mail hosting, SiteGround (confirmed with INIC on
2026-12-14), over SMTP (T3.1). SiteGround caps outgoing e-mail per hosted site, not per
mailbox: 400 per hour on StartUp, GrowBig, Ecommerce and Coderick, 800 on GoGeek and
Cloud, and every recipient counts. Above the cap it refuses mail ("Too many recipients"),
and repeated abuse can get the account suspended; then no State system's e-mail goes out,
Autentica's password e-mails included. Until T3.2 the worker sent as fast as jobs arrived.

The limit must hold summed over every worker instance, in any 60-minute window. Mail above
it must wait in its queue without spending an attempt or a pg-boss run, and must never be
marked `failed` for it. Urgent mail (access codes, password resets) must not wait behind a
full hour of normal mail. Everything stays on PostgreSQL and pg-boss (ADR 0002, CLAUDE.md
rule 8), and every instance must count against the database's clock.

Three approaches were considered:

- **A. Defer the job** (the planning doc's prompt for T3.2): take a job, ask for a slot,
  and with none free complete it and enqueue a successor with `startAfter`. Keeps
  `boss.work()`, but deferred jobs wake together and fight again, a deferred normal job
  that wakes first still beats urgent mail unless extra machinery is added, and every
  deferral rewrites a job.
- **B. Do not fetch without a slot**: the e-mail worker runs its own fetch loop; one
  transaction reserves a slot and fetches one job, and with no slot free fetches nothing.
- **C. Token bucket or fixed hourly counter**: simpler arithmetic, but both allow up to 2N
  in a rolling hour (a full bucket plus its refill, or N at 10:59 and N at 11:00).

## Decision

**B, a gate before the fetch** (chosen by the user on 2026-12-14). This departs from the
planning doc's prompt, which describes A: with B, waiting mail is an ordinary queued job,
pg-boss's own priority order (highest first) gives urgent mail the next free slot for free,
no job is rewritten while it waits, and the waiting count is simply the queue size. C is
rejected because it breaks the limit whatever window SiteGround uses.

**Budget.** `EMAIL_RATE_LIMIT_PER_HOUR` (default 400, SiteGround's smallest tier until INIC
confirms its plan), `EMAIL_RATE_SAFETY_MARGIN` (0.8) and `EMAIL_RATE_PRIORITY_RESERVE`
(0.2). Avisa sends at most `effective = floor(limit × margin)` in any 60 minutes (320), and
normal mail stops at `normalCap = floor(effective × (1 − reserve))` (256). One budget for
every `@avisa.gov.st` mailbox (bucket `smtp`), since SiteGround counts per site.

**Sliding window of send slots.** Each send takes a row in `email_send_slots`. A
reservation is one transaction under `pg_advisory_xact_lock` per bucket: delete the
bucket's slots older than an hour, count the rest, and if the budget allows it fetch one
job (`minPriority` 10 once `normalCap` is reached) with pg-boss `fetch({ db })` and insert
its slot. The job's activation and its slot commit or roll back together. A job whose slot
cannot be recorded (its delivery is missing, its id is not a UUID) is failed with
`INVALID_JOB` in the same transaction, under a savepoint, rather than rolled back to the top
of the queue where it would block every e-mail behind it. All times come from
`clock_timestamp()`.

**The e-mail fetch loop** replaces `boss.work()` for `deliver-email` only, with
`DELIVERY_EMAIL_CONCURRENCY` loops per instance. It reproduces what `work()` gave: the
run's AbortSignal on shutdown and on expiry, complete or fail with the attempt
(`{ id, retryCount }`), so pg-boss's retry back-off and dead letter still apply. A full
window makes a loop sleep until the oldest slot leaves it (at most 30 s at a time), never a
2 s poll against a full window. A run that never reached the provider gives its slot back.
On shutdown every queue stops fetching at once (pg-boss `offWork` for the `work()` queues),
and the loops' jobs are waited for, at most 15 s, before pg-boss and the pool stop.

**Counted at reservation, not at SMTP send.** A slot is taken when the job is fetched, a
moment before the SMTP transaction, and is kept by a send that ends in `retry` (the server
may have counted it). Goal 1 (no more than N reach the server in any 60 minutes) therefore
relies on the safety margin absorbing the send latency and clock skew between a slot's
time and the moment SiteGround counts the message; with 80 % of the cap that margin is
large.

**Throttled and cooldown.** If SiteGround still refuses for its cap (`SMTP_RATE_LIMITED`,
recognised from the reply text, 4xx or 5xx), the handler answers `throttled`: the delivery
stays `queued`, no attempt is counted, the slot is kept, and the gate pauses every instance
for `EMAIL_RATE_COOLDOWN_MINUTES` (15) through `email_rate_buckets.cooldown_until`. The
loop completes the job and sends a successor with the same data and priority, a new id and
`startAfter` at the end of the cooldown, in one transaction, so a throttle never spends a
run or reaches the dead letter queue. It logs `alert: 'smtp-rate-limit'`: the configured
budget is wrong.

**Priority reserve.** `templates.high_priority` (set with SQL until T4.1) gives a
template's e-mail job pg-boss priority 10. It is fetched first, and only it may use the
slots between `normalCap` and `effective`, so a burst of normal mail never holds an access
code back for most of an hour. Free-text notifications, SMS and in-app keep priority 0.

**Exposed.** `GET /health/email-rate` on the worker's health port (used, effective,
normalCap, secondsToNextSlot, coolingDownUntil, waiting). Every 5 minutes the worker logs
`alert: 'email-backlog'` if the e-mails waiting have stayed above `effective` for a full
hour.

The counters sit under `/health` on the worker's internal health port
(`WORKER_HEALTH_PORT`), beside `/health/live` and `/health/ready`, which CLAUDE.md rule 1
exempts from authentication. They carry no ids, recipients or content. T4.4 also exports
them on the token-protected `/metrics` as `avisa_email_rate_*` (ADR 0009). The platform must not expose the worker port publicly.

**Delivery row lock.** A run holds its delivery row `FOR NO KEY UPDATE NOWAIT`, not
`FOR UPDATE`. Two runs still exclude each other, but a send slot (whose foreign key points
at the delivery) can be inserted while a run holds the row. With `FOR UPDATE`, a run that
outlives its expiry blocked the retry's slot insert while that insert held the gate's
advisory lock, stalling every e-mail reservation. Do not go back to `FOR UPDATE`.

**Rolling deploys.** Workers from before this change still run `boss.work()` on
`deliver-email`, ungated, and would send past the budget beside the new loops. Stop the old
workers before the new ones start.

## Consequences

- The limit holds across any number of worker instances, and mail above it waits as an
  ordinary queued job: no failure, no attempt, no run spent.
- The e-mail queue no longer uses `boss.work()`: the loop owns settling, expiry and
  shutdown, and `src/worker.ts` must stop it before `boss.stop()` and the pool close. The
  worker's pool holds one more connection per e-mail loop for its reservations.
- Every e-mail send serialises briefly on one advisory lock; at a few hundred e-mails an
  hour that costs nothing.
- An e-mail to several recipients counts as one slot today; Avisa sends one recipient per
  delivery, so this holds until that changes.
- The rate-refusal matcher (`RATE_LIMIT_TEXT` in `smtp-handler.ts`: "too many recipients",
  "rate limit", "sending rate exceeded", Exim's "exceeded the max emails per hour", ...) is
  built from documented phrasings, to be corrected once a real SiteGround refusal is seen.
- Open: INIC's SiteGround plan (400 or 800 per hour). Open: whether `avisa.gov.st` is its
  own site or shares `inic.gov.st`'s; if it shares, Avisa shares the cap with INIC's staff
  mail and Autentica, and the margin must be much lower than 0.8.
- Rejected: A, deferring with `startAfter` (thundering herd on wake-up, priority needs extra
  machinery, a job rewrite per deferral); C, a token bucket or fixed hourly counter (up to
  2N in a rolling hour); a per-credential budget (SiteGround counts per site); Redis or a
  hosted queue (CLAUDE.md rule 8).
