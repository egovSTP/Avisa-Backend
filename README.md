# Avisa backend

Avisa is the Government of São Tomé and Príncipe's notification service, developed by
INIC. State systems send SMS, e-mail and in-app notifications through one API published
on the PDI. This repository holds the API and the delivery workers.

Rules and conventions for anyone working here (people and Claude Code) are in
[CLAUDE.md](CLAUDE.md). Architecture decisions are in [docs/adr](docs/adr).

> Status: scaffold (T0.1), local infrastructure (T0.2), the Express skeleton (T0.3),
> the data model (T1.1), authentication (T1.2), sending a notification (T1.3), the
> delivery pipeline with fake channel handlers (T1.4), message templates (T1.5),
> status webhooks (T1.6) and the hourly e-mail rate limit (T3.2).

## Prerequisites

- Node.js 26 LTS (the version is pinned in `.nvmrc`; with nvm: `nvm use`)
- npm 11 or later
- Docker with Docker Compose v2, for PostgreSQL, Mailpit and the Unitel simulator
  (see [Local infrastructure](#local-infrastructure))

## Getting started

```sh
npm ci
cp infra/.env.example infra/.env   # choose local passwords
npm run infra:up                   # PostgreSQL, Mailpit, Unitel simulator
npm run infra:smoke                # check that all three answer
cp .env.example .env      # then adjust the values (the database URLs must match infra/.env)
npm run db:migrate        # apply the migrations, as avisa_migrator
npm run dev               # API process, restarts on change
npm run dev:worker        # worker process, restarts on change
```

Both processes validate the environment first. If a variable is missing or invalid
they stop with a message listing every problem, for example:

```text
Invalid environment configuration:
  - DATABASE_URL: is required but missing
See .env.example for every variable and its meaning.
```

Production build:

```sh
npm run build
npm start                 # API:     node dist/server.js
npm run start:worker      # workers: node dist/worker.js
```

## Local infrastructure

Everything Avisa talks to in development runs in Docker, defined in
[infra/docker-compose.yml](infra/docker-compose.yml). Nothing here is for production.

```sh
cp infra/.env.example infra/.env   # once; infra/.env is git-ignored
npm run infra:up                   # build, start and wait until healthy
npm run infra:smoke                # one query, one email, one SMS; prints the results
npm run infra:down                 # stop; the database is kept
npm run infra:reset                # stop and wipe the database volume (then infra:up)
```

| Service          | Port (127.0.0.1 only) | What it is                                                      |
| ---------------- | --------------------- | --------------------------------------------------------------- |
| PostgreSQL 19    | 5432                  | The `avisa` database (and `avisa_shadow` for Prisma Migrate)    |
| Mailpit SMTP     | 1025                  | Catches every email; STARTTLS required (self-signed), any login |
| Mailpit web UI   | 8025                  | Read the caught emails: <http://localhost:8025>                 |
| Unitel simulator | 4010                  | Fake Unitel A2P SMS API, from `tools/unitel-sim`                |

Every port can be changed in `infra/.env` (`POSTGRES_PORT`, `MAILPIT_SMTP_PORT`,
`MAILPIT_UI_PORT`, `UNITEL_SIM_PORT`), for example when another project already uses 5432. Keep `DATABASE_URL` in the root `.env` in step with it.

### Database roles

The first start creates two roles, with the passwords from `infra/.env`
([infra/postgres/init/10-avisa-roles.sh](infra/postgres/init/10-avisa-roles.sh)):

- `avisa_migrator` owns the database and its schemas. Only migrations use it.
- `avisa_app` (LOGIN, NOSUPERUSER) can only read and write data: SELECT, INSERT,
  UPDATE and DELETE on tables and use of sequences, including on every table the
  migrator creates later. It cannot create, alter, drop or truncate anything, nor
  create temporary tables. The API and the workers use it (`DATABASE_URL`).

A migration that creates a new schema must also `GRANT USAGE ON SCHEMA <name> TO avisa_app`.
The script runs only on an empty volume: after changing a password or the database
name in `infra/.env`, run `npm run infra:reset` (this deletes the local data).

### Reading emails in Mailpit

Open <http://localhost:8025>. Every email sent to `127.0.0.1:1025` appears there,
whatever its recipient, and none leaves the machine. Click one to see it as HTML, as
plain text, its headers and its raw source; the HTML check tab flags markup that
email clients do not support. Mailpit keeps emails in memory, so restarting it
empties the mailbox. Tests can read the same emails through its API
(`GET http://localhost:8025/api/v1/messages`).

### The Unitel simulator

A stand-in for Unitel's A2P SMS API, following its documentation
([docs/providers/unitel/a2p-api.md](docs/providers/unitel/a2p-api.md)). Its request and
answer shapes live in [tools/unitel-sim/contract.ts](tools/unitel-sim/contract.ts). Like
Unitel, it has one endpoint and no status query or delivery report. To have the worker send
through it, set `UNITEL_BASE_URL=http://localhost:4010/smsa2pEmpresarial` and the other
`UNITEL_*` variables in `.env` (any non-empty values; see [.env.example](.env.example)).

```sh
# Send an SMS: answers [{"ResponseHeader":{"ResponseCode":1,...},"ResponseBody":{...}}]
curl -X POST http://localhost:4010/smsa2pEmpresarial/send_sms -H 'content-type: application/json' -d '{
  "OperationRequest": {
    "RequestHeader": {
      "User": {"UserID": "u"}, "RemoteHost": {"RemoteIP": "10.0.0.5"},
      "Autorization": {"UserName": "n", "CanalCode": "c", "RolesName": "r", "Password": "p"},
      "Token": {"TokenID": "t"}
    },
    "RequestBody": {"SMSA2P": {"SerialNo": "1000000000001", "Msisdn": "2399912345",
                               "Txt": "Teste", "ClientID": "c1"}}
  }}'
```

The simulator never stores or logs the message text, the password or the token, and logs
phone numbers masked. It keeps every accepted request as its own message, even with a
SerialNo it has already seen, so tests can count real sends.

#### Making the simulator fail

Change its behaviour while it runs, without a restart:

```sh
# Refuse with a ResponseCode (HTTP 200): -2, -100, or any undocumented code
curl -X PATCH http://localhost:4010/admin/behaviour -H 'content-type: application/json' \
  -d '{"sendMode":"code","responseCode":-100}'

# Check the accounts and the caller's IP, like Unitel: a wrong token gets -2, another IP -100
curl -X PATCH http://localhost:4010/admin/behaviour -H 'content-type: application/json' \
  -d '{"sendMode":"ok","accounts":{"c1":"t"},"allowedIps":["10.0.0.5"]}'

# Answer every send with an HTTP error (default status 503; 429 for throttling)
curl -X PATCH http://localhost:4010/admin/behaviour -H 'content-type: application/json' \
  -d '{"sendMode":"error","errorStatus":429}'

# Time out: hold the request for timeoutMs, then drop the connection without an answer.
# acceptOnTimeout: true also keeps the message, as if Unitel sent it and only the answer
# was lost; use it to test that a retry does not send blindly.
curl -X PATCH http://localhost:4010/admin/behaviour -H 'content-type: application/json' \
  -d '{"sendMode":"timeout","timeoutMs":15000,"acceptOnTimeout":true}'

curl http://localhost:4010/admin/behaviour        # current behaviour
curl http://localhost:4010/admin/messages         # messages so far (masked, no text)
curl -X POST http://localhost:4010/admin/reset    # back to the start-up behaviour; forget messages
```

To start in a given behaviour instead, set the `SIM_*` variables in `infra/.env`
(`SIM_SEND_MODE`, `SIM_RESPONSE_CODE`, `SIM_ERROR_STATUS`, `SIM_TIMEOUT_MS`,
`SIM_ACCEPT_ON_TIMEOUT`, `SIM_ACCOUNTS`, `SIM_ALLOWED_IPS`; meanings in
[infra/.env.example](infra/.env.example)) and run `npm run infra:up` again.

## The API skeleton

[src/app.ts](src/app.ts) builds the Express app without listening (tests drive it with
supertest); [src/server.ts](src/server.ts) wires the dependencies, listens and shuts
down.

| Endpoint            | What it answers                                                      |
| ------------------- | -------------------------------------------------------------------- |
| `GET /health/live`  | 200 while the process is up                                          |
| `GET /health/ready` | 200 when the database answers and pg-boss has started; 503 otherwise |
| `GET /openapi.json` | The OpenAPI 3.1 document ("Avisa"), generated from the zod schemas   |
| `GET /docs`         | Swagger UI over `/openapi.json` (when `API_DOCS_ENABLED`)            |

The health endpoints, `/openapi.json` and `/docs` are the only public routes. Everything
else is authenticated (ADR 0004).

**Swagger UI.** With `npm run dev`, open <http://localhost:3000/docs> (or your `PORT`) to
browse every endpoint, its request and response shapes and its errors. To try
`/notifications`, press **Authorize** and paste an API key (`npm run api-keys -- issue
<system> "local"`). Locally the PDI checks are off when `PDI_ALLOWED_IPS` and
`PDI_GATEWAY_SECRET` are empty. The page is on by default outside production and off in
production unless `API_DOCS_ENABLED=true`. It only shows the public document; calls made
from it are authenticated like any other.

**Authentication** ([src/auth](src/auth), [ADR 0004](docs/adr/0004-how-identity-reaches-avisa.md))
has two ways in, and each feature declares one as its `access`:

| `access`   | Routes           | Credential                                                     |
| ---------- | ---------------- | -------------------------------------------------------------- |
| `pdi`      | `/notifications` | `X-API-Key`: the system's Avisa API key, through the PDI       |
| `frontend` | `/admin`, `/me`  | `Authorization: Bearer` with the user's Autentica access token |

The authenticator puts a typed principal on `req.principal`: `{kind: 'system',
systemId, institutionId, apiKeyPrefix}` or `{kind: 'user', userId, roles,
institutionId}`. Guards (`requireSystem()`, `requireUser()`, `requireAdmin(roles)`,
`requireInstitutionManager(roles)`) answer 403. Header names, the Autentica issuer and
client, claim names and role names are configuration (the `API_KEY_HEADER`, `PDI_*`,
`AUTENTICA_*` and `AUTH_*` variables in `.env.example`). Tests use real keys held in
memory and mint Autentica tokens with a local key pair; see
[tests/support/auth.ts](tests/support/auth.ts).

**API keys.** A system gets its key from Avisa, then registers on the PDI as usual;
WSO2 checks its PDI token and passes the call on with the key. Avisa stores only the
key's SHA-256 hash and a public prefix (`avisa_` and 8 characters). Until the admin API
(T4.1) exists, use the CLI (in the container image: `node dist/cli/api-keys.js`):

```sh
npm run api-keys -- issue govpay "produção" --expires 2027-12-31   # prints the key once
npm run api-keys -- list govpay
npm run api-keys -- revoke avisa_Ab3dE6fG
```

Several keys can be active at once, so a system can rotate without downtime: issue the
new key, deploy it, then revoke the old one.

**Sending a notification** ([src/modules/notifications](src/modules/notifications)).
A system posts the request with an `Idempotency-Key` of its own (8 to 128 visible
characters, one per notification) and gets `202` at once; workers deliver later (ADR 0001):

```sh
curl -X POST "$AVISA/notifications" -H "X-API-Key: $KEY" -H "Idempotency-Key: govpay-recibo-0042" \
  -H 'Content-Type: application/json' -d '{
    "channels": ["sms", "email"],
    "recipient": { "phone": "991 2345", "email": "joana@example.org" },
    "template": { "key": "recibo" }, "variables": { "valor": "1 500,00 STN" },
    "reference": "GP-2026-0042" }'
# 202, Location: notifications/<id>
# {"id": "<id>", "reference": "GP-2026-0042", "deliveries": [{"channel": "sms", "status": "queued"}, …]}
```

- Instead of `template` + `variables`, `text` carries ready content per channel (`sms`,
  `emailSubject` with `emailText` and/or `emailHtml`, `inapp`). Each requested channel
  needs its recipient field (`phone`, `email`, `userId`). Phone numbers must be São Tomé
  and Príncipe mobile numbers; they are stored in E.164 (`+2399912345`).
- `senders.sms` must be a Sender ID assigned to the system (default: the system's; a
  system without one must name it, or gets a 400);
  `senders.email` must be the system's own address or its institution's. Templates must
  belong to the system. Every problem comes back in one 400 with a pointer per field.
- The same key and the same request again: `202` with the original notification and
  `Idempotent-Replayed: true`; nothing new is stored or enqueued. The same key with a
  different request: `409`.
- `GET /notifications/{id}` shows each channel's status, timestamps, attempts, SMS parts
  and last error. Another system's notification is a 404.
- The notification, its content, one `queued` delivery per channel with its first event
  and one pg-boss job per delivery are written in one transaction: pg-boss inserts the
  jobs with the transaction's own connection (`send()` with the `db` option), so there is
  no outbox. The job id is the delivery id (except an e-mail job replaced after a throttle,
  whose successor has a fresh id); jobs carry ids only.
- SMS text, from a template or ready-made, is sent in the GSM-7 basic set without
  accents (`ã` → `a`, `«»` → `"`), and its part count is stored on the delivery at once
  ([src/channels/sms/gsm7.ts](src/channels/sms/gsm7.ts)). A text over `SMS_MAX_PARTS`
  parts (default 3: 459 characters) is refused with a 400, never truncated. The Unitel
  handler sends that GSM-7 text and its part count replaces the stored one when sent.
- SMS usage is counted in `sms_usage_daily` per UTC day, system, institution and Sender
  ID (one Unitel account each), in the transaction that moves the delivery to `sent`:
  messages and parts. A failed or retried SMS is not counted; a delivered one is not
  counted twice.

**Templates** ([src/modules/templates](src/modules/templates)). A template version is
immutable: its declared variables and its content per channel (SMS text; e-mail subject,
text and HTML; in-app title, body and an optional link).

- The language is `{{name}}` and nothing else: no sections, conditions, partials or
  unescaped `{{{ }}}`. It is a renderer of our own ([language.ts](src/modules/templates/language.ts)),
  about sixty lines, instead of a Mustache library, whose extra features are exactly what
  we refuse.
- Variables are declared with a type, `[{"name": "valor", "type": "money"}]`: `string`
  (default), `number`, `date` (`2026-12-14`, or a date-time with its offset) or `money`
  (dobras, at most two decimals). Values are shown as in São Tomé and Príncipe:
  `14/12/2026`, `1 500,00 STN`. A missing, mistyped or undeclared variable gives one 400
  with a pointer per variable; a required variable is required only by the channels that
  use it.
- Values are made safe per channel: HTML-escaped in e-mail HTML, percent-encoded in the
  in-app link (whose `https://` origin is fixed by the template), and stripped of control
  characters everywhere, with no line breaks in a subject, a title or an SMS.
- Templates are created by the admin API (T4.1), which checks each version with
  `validateTemplateVersion()`. Until then, `npm run templates:seed -- <system>` adds two
  examples to a system outside production: `ordem-pagamento` (SMS) and
  `recibo-pagamento` (e-mail).

**pg-boss and readiness.** The API starts pg-boss with `migrate: false` and
`createSchema: false`: the runtime role `avisa_app` has data privileges only. The
`pgboss` schema and the queues `deliver-sms`, `deliver-email` and `deliver-inapp` are
installed by the migration `20261211130000_pgboss_queue`, run as `avisa_migrator`
(`npm run db:migrate`). Until it is applied, `/health/ready` answers 503 with
`"queue": "down"`. A pg-boss upgrade that changes its schema version needs a new
migration: `npm run pgboss:sql -- migrate <current version>` prints its SQL, and the
migrations test fails until it exists.

**Delivering** ([src/worker.ts](src/worker.ts), [src/modules/deliveries](src/modules/deliveries),
[src/queue/delivery-workers.ts](src/queue/delivery-workers.ts)). The worker process runs
one pg-boss worker per channel queue (`DELIVERY_*_CONCURRENCY` jobs at once each) and
one on the dead letter queue `deliver-dead`. At start-up it sets each queue's retry
limit, exponential back-off with jitter (`DELIVERY_RETRY_DELAY_SECONDS`, capped at
`DELIVERY_RETRY_DELAY_MAX_SECONDS`) and expiry (`DELIVERY_JOB_EXPIRE_SECONDS`) with
`updateQueue`; the schema is never changed at run time. For each job it:

- locks the delivery row (`FOR NO KEY UPDATE NOWAIT`) for the whole provider call, so two
  workers can never send the same delivery; a second one gets the job back for later;
- skips it unless it is still `queued`;
- if an earlier attempt already got a provider reference, asks the handler to poll it
  instead of sending again (without `poll`, the delivery waits for a delivery report);
- otherwise calls its channel's `ChannelHandler.send` ([src/channels/handler.ts](src/channels/handler.ts)),
  which answers `sent`, `delivered`, `retry` or `failed`;
- writes the result through the `DeliveryStateMachine` ([state-machine.ts](src/modules/deliveries/state-machine.ts)).

The state machine allows `queued → sent | delivered | failed` and `sent → delivered | failed`
only. Each change and its `delivery_events` row are written in one transaction, with the
current status in the `UPDATE`'s `WHERE` clause. An update that would go backwards (a late
provider report) is stored as an event with `applied = false` and changes nothing. After
the commit, each change is published on an in-process bus (`DeliveryStatusChanged`) and
counted in the per-channel metrics (`queued`, `sent`, `delivered`, `failed`, `retries`,
for T4.4). Work that must commit with the change runs inside its transaction
(`inTransaction` hooks): the webhook recorder, below.

A `retry` answer, or a handler that throws, retries the job with back-off; after
`DELIVERY_*_MAX_ATTEMPTS` attempts the delivery is `failed` with the last error code. A
worker that crashes mid-job leaves its job active: pg-boss expires it and another worker
runs it again (the crashed attempt was rolled back and does not count). A job that runs
out of pg-boss retries goes to `deliver-dead`, which fails its delivery with `WORKER_LOST`
if it is still `queued`.

SMS goes through Unitel when `UNITEL_BASE_URL` is set
([src/channels/sms/unitel-handler.ts](src/channels/sms/unitel-handler.ts); how each Unitel
answer maps to an outcome: [docs/providers/unitel/status-mapping.md](docs/providers/unitel/status-mapping.md)).
E-mail goes over SMTP when `SMTP_HOST` is set
([src/channels/email/smtp-handler.ts](src/channels/email/smtp-handler.ts)). In-app still
has a fake handler (`delivered`) until T3.3, and so does a channel whose provider is not
configured. The worker refuses the fakes in production: there, jobs wait in their queues
until a real handler exists.

**E-mail over SMTP.** Port 587 with STARTTLS required: a server that does not offer it, or
whose certificate is not trusted, gets no message and no password (`SMTP_TLS`, retried).
One pooled transport per SMTP login: a sender (`email_senders.credential_ref`, e.g.
`SMTP_GOVPAY`) logs in with `<REF>_USER` / `<REF>_PASSWORD`; `SMTP_USER` /
`SMTP_PASSWORD` is the `SMTP` reference.

Avisa's default sender, used when neither the request, the system nor its institution
names one, is in the database: `settings.default_email_sender_id`, pointing at
`noreply@avisa.gov.st` (reference `SMTP`) to start. The admin API (T4.1) and dashboard
(T5.2) change it there; no release needed. It is resolved when a request is accepted and
stored on the delivery. `SMTP_DEFAULT_FROM` is a last resort, used only if the database
has no default sender at all.

- From: `"<System display name>" <sender address>`; Reply-To: `systems.email_reply_to`, if set.
- Always an HTML and a text part (the missing one is made from the other), a Message-ID
  `<delivery id>@avisa.gov.st` that is the same on every attempt and becomes the provider
  reference, and the headers `Auto-Submitted: auto-generated`,
  `X-Auto-Response-Suppress: All` and `X-Avisa-Notification: <notification id>`.

| SMTP answer                              | Outcome  | Error code                         |
| ---------------------------------------- | -------- | ---------------------------------- |
| 250 to the message                       | `sent`   | (Message-ID as reference)          |
| 5xx to the recipient or the message      | `failed` | `SMTP_<code>`                      |
| 5xx to `MAIL FROM` (sender not allowed)  | `failed` | `SMTP_<code>`, alert               |
| 4xx                                      | `retry`  | `SMTP_<code>`                      |
| Login refused (even a 5xx such as 535)   | `retry`  | `SMTP_AUTH_<code>`, alert          |
| No STARTTLS, untrusted certificate       | `retry`  | `SMTP_TLS`, alert                  |
| Connection refused, dropped or timed out | `retry`  | `SMTP_CONNECTION` / `SMTP_TIMEOUT` |
| The sender's login not configured        | `retry`  | `SMTP_NO_CREDENTIALS`, alert       |

A refused login is retried rather than failed because it is Avisa's configuration, not
the message: every e-mail would fail the same way until someone fixes it.

**Hourly e-mail rate (T3.2, [ADR 0006](docs/adr/0006-email-rate-limit.md)).** SiteGround,
INIC's mail hosting, caps outgoing e-mail per hosted site and per hour (400 or 800, every
recipient counted) and refuses mail above it. Avisa stays below that cap, summed over every
worker instance:

| Variable                      | Default | Meaning                                                               |
| ----------------------------- | ------- | --------------------------------------------------------------------- |
| `EMAIL_RATE_LIMIT_PER_HOUR`   | 400     | The provider's cap per hour (a whole number, 1 to 100000)             |
| `EMAIL_RATE_SAFETY_MARGIN`    | 0.8     | Share of the cap Avisa uses, above 0 and at most 1                    |
| `EMAIL_RATE_PRIORITY_RESERVE` | 0.2     | Share of that kept for high-priority e-mail, from 0 up to but below 1 |
| `EMAIL_RATE_COOLDOWN_MINUTES` | 15      | Pause after the provider refuses for its cap (1 to 1440)              |

Avisa sends at most `effective = floor(limit × margin)` e-mails in any 60 minutes (320 with
the defaults), and normal e-mail stops at `normalCap = floor(effective × (1 − reserve))`
(256): the rest is kept for high-priority e-mail. The worker checks the configuration at
start and refuses one that leaves no room for an e-mail.

- The e-mail queue has no pg-boss `work()` worker: `DELIVERY_EMAIL_CONCURRENCY` fetch loops
  ([src/queue/email-worker.ts](src/queue/email-worker.ts)) each reserve a send slot and
  fetch one job in the same transaction, under an advisory lock, in a sliding window of the
  last hour (`email_send_slots`, [src/channels/email/rate-gate.ts](src/channels/email/rate-gate.ts)).
  With no slot free, no job is fetched: the e-mail stays `queued`, its job waits in the
  queue, and no attempt is counted. It goes out once a slot frees.
- A run that never reaches the provider (the delivery is no longer queued, busy, or purged)
  gives its slot back.
- If the provider still refuses for its cap (`SMTP_RATE_LIMITED`), the delivery stays
  `queued` with no attempt, every instance pauses for `EMAIL_RATE_COOLDOWN_MINUTES`
  (`email_rate_buckets`), the job is replaced by one that starts when the pause ends, and an
  `alert: 'smtp-rate-limit'` is logged: the configured limit is wrong.
- Every 5 minutes the worker checks the e-mails waiting; if they have stayed above
  `effective` for a full hour it logs `alert: 'email-backlog'`: the hourly cap is too small
  for the load.

**High-priority templates.** Until the admin API (T4.1) can set it, flag a template with SQL:

```sql
UPDATE templates SET high_priority = true WHERE system_id = '<system id>' AND key = '<template key>';
```

Only the e-mail job of a notification made from such a template jumps the queue (pg-boss
priority 10) and may use the reserved share; its SMS and in-app jobs, and free-text
notifications, keep priority 0. Flag access codes and password resets, not newsletters.

`GET /health/email-rate` on the worker's health port answers the rate as JSON, the same on
every instance (it reads the database); 404 when the worker does not work e-mail:

```json
{
  "used": 120,
  "effective": 320,
  "normalCap": 256,
  "secondsToNextSlot": 0,
  "coolingDownUntil": null,
  "waiting": 4
}
```

`used` counts the slots of the last hour; `secondsToNextSlot` is 0 while one is free and no
pause runs, otherwise the longer of the wait for a slot and the rest of the pause;
`coolingDownUntil` is set during a pause; `waiting` is pg-boss's count of ready e-mail jobs
(refreshed about once a minute). The counters sit under `/health` on the worker's internal
port, which CLAUDE.md rule 1 leaves unauthenticated; they carry no ids, recipients or
content. T4.4 folds them into `/metrics`. Never expose the worker port outside the cluster.

**Deploying a change to the e-mail worker.** Workers from before T3.2 still run pg-boss
`work()` on `deliver-email`, ungated: during a rolling deploy they would send past the
hourly budget. Stop the old workers before the new ones start.

**Worker health.** The worker serves `/health/live` and `/health/ready` on
`WORKER_HEALTH_PORT` (default 4001): database, queue and, with SMTP, the login (connect,
STARTTLS, log in; a result is reused for 60 s, a failure for 15 s). The login is also
checked once at start. An SMTP problem makes the worker not ready and raises an alert; the
API stays ready and e-mails wait in their queue. Probe 4000 for the API and 4001 for the
worker. The same port serves `GET /health/email-rate` (above). On SIGTERM every queue stops
taking jobs at once; the worker waits for the e-mail loops' jobs (at most 15 s), then for
pg-boss's (at most 10 s), then closes the pool.

An answer that leaves it unknown whether the provider took the message (a timeout after
the request was sent) is `retry` with `ambiguous: true`: the worker counts it in
`ambiguous_attempts`, and the Unitel handler resends at most once, with the same SerialNo,
before leaving the delivery `queued` with `AWAITING_DELIVERY_REPORT`. When the attempts run
out on such an answer, the delivery is not marked `failed`, for the same reason.

To check the Unitel credentials, IP allowlist and a Sender ID from staging, send one real
SMS with `npm run sms:test -- --staging +2399912345 [--sender GOV.ST]`
([scripts/send-test-sms.ts](scripts/send-test-sms.ts)). It is billed, and it bypasses the
API and the queue.

**Status webhooks** ([src/modules/webhooks](src/modules/webhooks),
[ADR 0005](docs/adr/0005-status-webhooks.md), and for integrators
[docs/webhooks.md](docs/webhooks.md)). Every applied status change records a
`webhook_dispatches` row in its own transaction, for the notification's `callback_url`
or else its system's `webhook_url`; nothing is recorded without either. The worker sends
them from the `webhook` queue (`WEBHOOK_CONCURRENCY` at once), one job per dispatch:

- a notification's dispatches go out one at a time, in order: only the oldest pending one
  has a job, and finishing it queues the next (both under a per-notification advisory lock);
- the body is `{notificationId, reference, channel, status, previousStatus, at, errorCode?,
parts?}`, never content or recipient, with `Avisa-Event-Id` (the dispatch id) and
  `Avisa-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`, one `v1` per secret still
  valid;
- the SSRF guard resolves the host and refuses any address that is not public unless it is
  on `WEBHOOK_ALLOWED_HOSTS`, then connects to that address; production needs https;
- 2xx is success; anything else is retried with back-off (`WEBHOOK_RETRY_DELAY_SECONDS`
  up to `WEBHOOK_RETRY_DELAY_MAX_SECONDS`) until `WEBHOOK_MAX_ATTEMPTS` calls or
  `WEBHOOK_MAX_AGE_HOURS`; a refused URL, or a system without a secret, fails at once.
  Every call is stored in `webhook_attempts`.

Secrets are generated by Avisa, shown once and stored encrypted (AES-256-GCM) with
`WEBHOOK_SECRETS_KEY`; without that key the worker sends no webhook (they wait in the
queue). Until the admin API (T4.1), issue them from the command line:

```sh
npm run webhook-secrets -- issue govpay                    # first secret, printed once
npm run webhook-secrets -- rotate govpay --grace-hours 24  # new one; the old signs 24 h more
npm run webhook-secrets -- list govpay
npm run webhook-secrets -- revoke whsec_AbCdEfGh            # stops signing at once
```

**Errors** are RFC 9457 `application/problem+json`, with titles and details in pt-PT:

```json
{
  "type": "urn:avisa:problem:validation-error",
  "title": "Os dados do pedido não são válidos",
  "status": 400,
  "detail": "Corrija os campos indicados e repita o pedido.",
  "instance": "/notifications",
  "requestId": "6f1c…",
  "errors": [{ "location": "body", "pointer": "/to", "detail": "Campo obrigatório." }]
}
```

Throw a subclass of `AppError` ([src/http/errors.ts](src/http/errors.ts)), such as
`NotFoundError` or `ConflictError`, with a pt-PT detail. A `ZodError` becomes a 400 with
the failing fields; anything else becomes a 500 whose message and stack are shown only
outside production (and always logged, redacted).

**Validation and OpenAPI.** Describe a route once with zod (import `z` from
`src/http/zod.ts`): `validate({ params, query, body })` checks the request and types
`req`, and the same schemas go into the OpenAPI registry. A feature plugs in through
`createApp({ features: [...] })`; [src/features.ts](src/features.ts) builds the list from
the services the server wires. A feature's routes are relative to its `basePath`, and
they all sit behind the authenticator for its `access`:

```ts
export function notificationsFeature(service: NotificationService): Feature {
  return {
    basePath: '/notifications',
    access: 'pdi',
    register(router, openapi) {
      router.use(requireSystem());
      openapi.registerPath({ method: 'post', path: '/notifications', request: { body: … }, responses: { … } });
      router.post('/', validate({ body: createNotificationBodySchema }), async (req, res) => { … });
    },
  };
}
```

**Logging** is winston, one JSON object per line on stdout, with the request id
(`X-Request-Id` from the PDI, or a new UUID, echoed in the response) on every line of a
request. The redaction layer ([src/logging/redact.ts](src/logging/redact.ts)) masks
phone numbers (`99***45`) and e-mail addresses (`j***@example.org`) in every string,
and replaces `Authorization`, `X-API-Key`, `X-JWT-Assertion` and `X-PDI-Gateway-Secret` headers and any field named `body`,
`text`, `html` or `variables`. Request bodies are never logged.

**Shutdown.** On SIGTERM or SIGINT, `/health/ready` turns 503, the server stops
accepting connections and waits for the requests in flight, then pg-boss and the
database pool stop and the process exits 0. After 25 seconds the remaining connections
are cut and it exits 1.

## Testing and checks

```sh
npm run lint              # ESLint and Prettier
npm run typecheck         # tsc, no output
npm test                  # unit tests (src/, tests/ and tools/ **/*.test.ts)
npm run test:integration  # integration tests (tests/integration/**/*.int.test.ts)
```

Run `npm run lint && npm run typecheck && npm test` before opening a pull request.
Every pull request and every push to `main` runs the CI pipeline: what it runs, how to
reproduce each job and the branch protection settings are in [docs/ci.md](docs/ci.md).
Integration tests need Docker: they start their own PostgreSQL 19 with Testcontainers
(not the one from `infra:up`), and will use Mailpit for e-mail.

## Scripts

| Script                      | What it does                                                            |
| --------------------------- | ----------------------------------------------------------------------- |
| `dev` / `dev:worker`        | Run the API / workers from source with `tsx`, restarting on change      |
| `build`                     | Compile `src/` to `dist/` with `tsc`                                    |
| `start` / `start:worker`    | Run the compiled API / workers                                          |
| `lint`                      | ESLint (type-aware) and Prettier check; `format` rewrites with Prettier |
| `typecheck`                 | Type-check source and tests                                             |
| `test` / `test:integration` | Jest unit / integration tests                                           |
| `test:coverage`             | Unit tests with a coverage report in `coverage/`                        |
| `openapi:export`            | Write the OpenAPI document to `dist/openapi.json` (no database needed)  |
| `pgboss:sql`                | Print pg-boss's install or upgrade SQL, for a migration                 |
| `templates:seed`            | Add the two example templates to a system (not in production)           |
| `webhook-secrets`           | Issue, rotate, list and revoke a system's webhook signing secrets       |
| `senders:seed`              | Add the `UNITEL_SENDERS` Sender IDs; `-- --system <name>` assigns them  |
| `db:migrate`                | Apply pending migrations (`prisma migrate deploy`, as avisa_migrator)   |
| `db:migrate:dev`            | Create and apply a migration from `prisma/schema.prisma` (development)  |
| `db:status`                 | Show which migrations are applied                                       |
| `infra:up` / `infra:down`   | Start (and wait until healthy) / stop the local infrastructure          |
| `infra:reset`               | Stop it and wipe its volumes: the local database starts empty again     |
| `infra:logs`                | Follow the logs of the local infrastructure                             |
| `infra:smoke`               | Check PostgreSQL, Mailpit and the Unitel simulator end to end           |

## Layout

```text
src/
  app.ts           builds the Express app (no listen)
  server.ts        API entry point: wiring, listen, graceful shutdown
  worker.ts        worker entry point
  config/          environment validation (env.ts)
  cli/             operator commands (api-keys.ts, seed-templates.ts, webhook-secrets.ts)
  http/            errors (AppError), problem+json, OpenAPI, zod with pt-PT messages
  logging/         winston logger, request context, redaction
  modules/<feature>/{routes,service,repository,schemas}.ts
  channels/sms|email|inapp/
  queue/           pg-boss setup and job definitions
  db/              Prisma client and repositories (the only place allowed to import it)
  auth/            authentication: system API keys, Autentica tokens, principal, guards
  middleware/      request id, request log, validate(), 404 and error handler
tests/
  integration/     *.int.test.ts against real services (supertest, Testcontainers)
  support/         shared test helpers (auth.ts: test tokens and key sets)
  tooling/         tests of the project's own tooling rules
prisma/            schema.prisma and migrations/ (see docs/data-model.md)
infra/             local development infrastructure (docker-compose.yml, Postgres init)
scripts/           development scripts (smoke-infra.ts, export-openapi.ts)
tools/unitel-sim/  Unitel A2P simulator (an npm workspace; never deployed)
.github/           CI workflow and its shared setup action
Dockerfile         one image for the API (default command) and the worker
docs/
  ci.md            the CI pipeline and branch protection settings
  data-model.md    tables, ER diagram, privileges and retention
  webhooks.md      status webhooks, for the teams of the calling systems (pt-PT)
  adr/             architecture decision records
  proposal/        the original proposal (v1.0)
```

A lint rule forbids importing `@prisma/client` (or a client generated in `src/db`)
anywhere outside `src/db`.

## Module system

The project uses native ES modules (`"type": "module"`, TypeScript `module: nodenext`):

- pg-boss 12 ships only as ES modules. Node can load it from CommonJS, but Jest in
  CommonJS mode cannot (`require` of an ES module fails), so a CommonJS setup would
  need special handling in every test that touches the queue. We checked this before
  choosing.
- Prisma 7's generated client is ES-module first, and zod 4 ships as ES modules.
- The cost: Jest runs ES modules behind Node's `--experimental-vm-modules` flag (the
  test scripts pass it), relative imports end in `.js` (`import { x } from './x.js'`),
  and module mocks use `jest.unstable_mockModule` instead of `jest.mock`.

TypeScript is pinned to 6.0: TypeScript 7 is not yet supported by ts-jest or
typescript-eslint.
