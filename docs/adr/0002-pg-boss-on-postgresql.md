# 0002. pg-boss on PostgreSQL instead of Redis

- Status: accepted
- Date: 2026-12-10

## Context

Delivery needs a durable job queue with retries, back-off, scheduled jobs and
dead-lettering (ADR 0001). Avisa already depends on PostgreSQL for its data. INIC
runs the service on its own infrastructure, and CLAUDE.md rules out hosted queues
and foreign cloud services in the core. Volumes are transactional messages from
State systems, not bulk marketing: thousands to tens of thousands a day.

## Decision

Use pg-boss, a job queue stored in PostgreSQL, for every background job: channel
deliveries, webhook calls, scheduled jobs (retention purge, bounce polling,
institution sync). No Redis.

## Consequences

- One stateful component to run, back up and secure instead of two.
- A notification and its jobs are written in the same transaction, so a job never
  exists without its notification and a stored notification is never left without
  its job.
- Queue load lands on the database: monitor queue depth and database load (T4.4), and
  revisit this decision if sustained volume outgrows it.
- pg-boss is ESM-only, which is one reason the project uses native ES modules
  (see README, "Module system").
- Rejected: BullMQ on Redis (a second stateful service, no shared transaction with
  the data); a hosted queue (against the no-foreign-cloud rule).
