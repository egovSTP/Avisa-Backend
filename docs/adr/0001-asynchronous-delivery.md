# 0001. Asynchronous delivery: 202 and a queue

- Status: accepted
- Date: 2026-12-10

## Context

State systems call Avisa while serving their own users (GovPay confirming a payment,
a portal registering a request). SMS goes through the Unitel A2P API and e-mail
through SMTP; both can be slow, rate limited or briefly unavailable. If the API sent
messages inside the request, every caller would inherit those delays and failures,
and a timeout would leave the caller unsure whether the message went out.

## Decision

The API never sends anything itself. `POST /notifications` validates the request,
stores the notification and its per-channel deliveries, and enqueues the delivery
jobs in one database transaction, then answers `202 Accepted` with the notification
id. Separate worker processes take the jobs and talk to the providers.

Each delivery moves `queued -> sent -> delivered | failed`, and every transition is
stored as an event. `sent` means the provider accepted the message; `delivered`
needs proof from the provider. Callers learn the outcome through
`GET /notifications/{id}` or signed webhooks.

## Consequences

- Callers get a fast, predictable answer, and provider outages become retries in the
  queue instead of errors at the caller.
- The API and the workers scale and restart independently (`src/server.ts`,
  `src/worker.ts`).
- Callers must handle an outcome that arrives later; the API reference and the
  webhooks are part of the contract.
- Duplicates are prevented by the unique `(system_id, idempotency_key)`, not by the
  caller waiting.
- Rejected: synchronous sending (couples callers to provider latency and failures).
