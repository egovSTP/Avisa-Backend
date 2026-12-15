# 0009. Metrics: who may read them, and how

- Status: accepted; amends CLAUDE.md rule 1 (a third way in, for Prometheus only)
- Date: 2026-12-15

## Context

Avisa runs as two API and two worker instances on INIC's VMs (Docker Compose, Nginx as the
internal load balancer). INIC had no monitoring; T4.4 brings Prometheus and Alertmanager
with it. Prometheus must read each instance on its own, not through the load balancer,
which would hide which one is down. Rule 1 allowed only two ways in (API key through the
PDI, the Avisa-Frontend session) and left only `/health` and `/openapi.json` open.

The metrics carry no personal data, but they do show which systems use Avisa and how much,
the state of the queues and of the providers: not for anyone on the network.

## Decision

- `GET /metrics` on the API's port (4000) and on the worker's health port (4001), in the
  Prometheus text format, behind a bearer token: `METRICS_TOKEN` (at least 32 characters),
  sent by Prometheus from a file. Without the variable, `/metrics` answers 404: it is never
  served open. A wrong token gets 401 problem+json.
- It is not in the OpenAPI document, so it never reaches the PDI, and the load balancer
  answers 404 for it. Prometheus scrapes each instance at its private address.
- Database-wide figures (queues, webhook backlog, daily-limit usage, the e-mail rate) are
  read on each scrape, cached 15 s, on every instance; rules take `max without (instance)`.
  Counters are per process; rules sum them. A source that cannot be read reports
  `avisa_metrics_source_up = 0` instead of failing the scrape.
- `/health/email-rate` (T3.2) stays: the same numbers as JSON for an operator at the
  worker's port. It carries counters only.

## Consequences

- One more secret to rotate (docs/runbook.md); a leaked token shows usage figures, nothing
  more, and changes nothing.
- The alert rules live in the repository (deploy/monitoring/rules) and are tested with
  `promtool` in CI.
- Rejected: an IP allowlist only (Docker's port publishing makes the peer address
  unreliable); serving metrics on a third port (one more port per instance to firewall, and
  the token is needed anyway); pushing to a gateway (a hosted or extra component, rule 8).
