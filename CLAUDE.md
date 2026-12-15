# Avisa Backend

Avisa is the Government of São Tomé and Príncipe's notification service, built and
run by INIC. Any State system sends SMS, email and in-app notifications through one
API published on the PDI (WSO2 API Manager). This repo is the API and the delivery
workers: Node.js LTS, TypeScript (strict), Express 5, PostgreSQL, Prisma, pg-boss.

## Non-negotiable rules

1. Two ways in (ADR 0004, ADR 0006). State systems call the exposed API
   (/notifications) only through the PDI, with the API key Avisa issued them
   (X-API-Key; only its hash is stored). People use Avisa-Frontend (/admin, /me):
   Avisa is the OIDC client of Autentica and keeps their session; the browser holds
   only an opaque HttpOnly cookie, and /auth/* creates and ends it. Every other route
   except /health and /openapi.json is authenticated one way or the other; anything
   else is rejected. /metrics is for Prometheus only: a bearer token (METRICS_TOKEN),
   never on the PDI or the load balancer (ADR 0009). Never trust a system or user id taken from the body or query.
2. The API never sends anything itself. POST /notifications validates, stores and
   enqueues in one transaction, then answers 202. Workers deliver.
3. Per channel, a delivery moves queued -> sent -> delivered | failed and every
   transition is stored as an event. "sent" means accepted by the provider;
   "delivered" needs proof from the provider. Never report success you did not get.
   The one way back: an operator may replay a failed delivery the provider never
   took (failed -> queued, an event of kind replayed; ADR 0008).
4. Idempotency: (system_id, idempotency_key) is unique. A repeated request returns
   the original notification; it never sends twice. Retries reuse the same
   provider message reference where the provider supports it.
5. Each system only sees its own notifications and only uses the senders and
   templates assigned to it. Users only see their own inbox (identity from token).
6. Personal data: phone numbers and emails are masked in logs (99***45,
   j***@example.org); message bodies are never logged. Content is purged after the
   retention period; the delivery record stays.
7. Secrets (Unitel, SMTP, webhook secrets) come from environment variables (a vault
   in production). Never commit secrets; never log tokens or API keys (the key's
   prefix is fine).
8. No foreign cloud services in the core: no Firebase, no hosted queues.

## Conventions

- Layout: src/modules/<feature>/{routes,service,repository,schemas}.ts, plus
  src/channels/<sms|email|inapp>, src/queue, src/db, src/auth, src/config,
  src/middleware.
- Validate all input with zod; the OpenAPI document is generated from the same schemas.
- Errors use RFC 9457 problem+json. Messages shown to people in Portuguese (pt-PT);
  code, comments, commits and logs in English.
- Providers sit behind an interface (SmsProvider, EmailProvider) with a fake for
  tests. Never call Unitel or the real SMTP server from tests.
- Tests: Jest. Anything that touches the DB runs against a real PostgreSQL
  (Testcontainers), never mocks. Email tests use Mailpit.
- Migrations: Prisma Migrate; hand-written SQL where Prisma cannot express it.
- Before finishing: npm run lint && npm run typecheck && npm test. Then report what
  changed, what you could not verify, and any decision that needs an ADR.

## References

- docs/proposal/Servico-Central-Notificacoes-Proposta.pdf (v1.0; product name is now Avisa)
- docs/adr/ (architecture decision records)
