# Avisa backend

Avisa is the Government of São Tomé and Príncipe's notification service, developed by
INIC. State systems send SMS, e-mail and in-app notifications through one API published
on the PDI. This repository holds the API and the delivery workers.

Rules and conventions for anyone working here (people and Claude Code) are in
[CLAUDE.md](CLAUDE.md). Architecture decisions are in [docs/adr](docs/adr).

> Status: project scaffold (T0.1) and local infrastructure (T0.2). There are no routes,
> database schema or workers yet.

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
cp .env.example .env      # then adjust the values (DATABASE_URL must match infra/.env)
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

| Service          | Port (127.0.0.1 only) | What it is                                                   |
| ---------------- | --------------------- | ------------------------------------------------------------ |
| PostgreSQL 19    | 5432                  | The `avisa` database (and `avisa_shadow` for Prisma Migrate) |
| Mailpit SMTP     | 1025                  | Catches every email; no STARTTLS, any credentials accepted   |
| Mailpit web UI   | 8025                  | Read the caught emails: <http://localhost:8025>              |
| Unitel simulator | 4010                  | Fake Unitel A2P SMS API, from `tools/unitel-sim`             |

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

We do not have Unitel's API documentation yet. The simulator's request and response
shapes are provisional and live in one file,
[tools/unitel-sim/contract.ts](tools/unitel-sim/contract.ts), which T2.1 aligns with
the real API.

```sh
# Send an SMS: answers {"messageId": "sim-..."}
curl -X POST http://localhost:4010/send -H 'content-type: application/json' \
  -d '{"from":"AVISA","to":"+2399912345","text":"Teste"}'

# Its delivery status: accepted, then delivered (or failed) after the configured delay
curl http://localhost:4010/status/sim-...
```

The simulator never stores or logs the message text, and logs phone numbers masked.

#### Making the simulator fail

Change its behaviour while it runs, without a restart:

```sh
# Answer every send with an HTTP error (default status 503)
curl -X PATCH http://localhost:4010/admin/behaviour -H 'content-type: application/json' \
  -d '{"sendMode":"error","errorStatus":502}'

# Time out: hold the request for timeoutMs, then drop the connection without an answer.
# acceptOnTimeout: true also keeps the message, as if Unitel sent it and only the answer
# was lost; use it to test that a retry never sends twice.
curl -X PATCH http://localhost:4010/admin/behaviour -H 'content-type: application/json' \
  -d '{"sendMode":"timeout","timeoutMs":15000,"acceptOnTimeout":true}'

# Accept, then report "failed" (or "delivered", or "none" to stay accepted) after 5 s
curl -X PATCH http://localhost:4010/admin/behaviour -H 'content-type: application/json' \
  -d '{"sendMode":"ok","outcome":"failed","deliveryDelayMs":5000}'

curl http://localhost:4010/admin/behaviour        # current behaviour
curl http://localhost:4010/admin/messages         # messages so far (masked, no text)
curl -X POST http://localhost:4010/admin/reset    # back to the start-up behaviour; forget messages
```

A behaviour change applies to messages sent after it; earlier messages keep the
outcome they were accepted with.

To start in a given behaviour instead, set the `SIM_*` variables in `infra/.env`
(`SIM_SEND_MODE`, `SIM_ERROR_STATUS`, `SIM_TIMEOUT_MS`, `SIM_ACCEPT_ON_TIMEOUT`,
`SIM_DELIVERY_OUTCOME`, `SIM_DELIVERY_DELAY_MS`; meanings in
[infra/.env.example](infra/.env.example)) and run `npm run infra:up` again.

## Testing and checks

```sh
npm run lint              # ESLint and Prettier
npm run typecheck         # tsc, no output
npm test                  # unit tests (src/, tests/ and tools/ **/*.test.ts)
npm run test:integration  # integration tests (tests/integration/**/*.int.test.ts)
```

Run `npm run lint && npm run typecheck && npm test` before opening a pull request.
Integration tests use a real PostgreSQL through Testcontainers and Mailpit for e-mail,
so they need Docker; there are none yet.

## Scripts

| Script                      | What it does                                                            |
| --------------------------- | ----------------------------------------------------------------------- |
| `dev` / `dev:worker`        | Run the API / workers from source with `tsx`, restarting on change      |
| `build`                     | Compile `src/` to `dist/` with `tsc`                                    |
| `start` / `start:worker`    | Run the compiled API / workers                                          |
| `lint`                      | ESLint (type-aware) and Prettier check; `format` rewrites with Prettier |
| `typecheck`                 | Type-check source and tests                                             |
| `test` / `test:integration` | Jest unit / integration tests                                           |
| `infra:up` / `infra:down`   | Start (and wait until healthy) / stop the local infrastructure          |
| `infra:reset`               | Stop it and wipe its volumes: the local database starts empty again     |
| `infra:logs`                | Follow the logs of the local infrastructure                             |
| `infra:smoke`               | Check PostgreSQL, Mailpit and the Unitel simulator end to end           |

## Layout

```text
src/
  server.ts        API entry point
  worker.ts        worker entry point
  config/          environment validation (env.ts)
  modules/<feature>/{routes,service,repository,schemas}.ts
  channels/sms|email|inapp/
  queue/           pg-boss setup and job definitions
  db/              Prisma client and repositories (the only place allowed to import it)
  auth/            PDI token verification
  middleware/      Express middleware
tests/
  integration/     *.int.test.ts against real services
  tooling/         tests of the project's own tooling rules
infra/             local development infrastructure (docker-compose.yml, Postgres init)
scripts/           development scripts (smoke-infra.ts)
tools/unitel-sim/  Unitel A2P simulator (an npm workspace; never deployed)
docs/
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
