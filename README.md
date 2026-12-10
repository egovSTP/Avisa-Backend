# Avisa backend

Avisa is the Government of São Tomé and Príncipe's notification service, developed by
INIC. State systems send SMS, e-mail and in-app notifications through one API published
on the PDI. This repository holds the API and the delivery workers.

Rules and conventions for anyone working here (people and Claude Code) are in
[CLAUDE.md](CLAUDE.md). Architecture decisions are in [docs/adr](docs/adr).

> Status: project scaffold (T0.1). There are no routes, database schema or workers yet.

## Prerequisites

- Node.js 26 LTS (the version is pinned in `.nvmrc`; with nvm: `nvm use`)
- npm 11 or later
- PostgreSQL, Mailpit and the Unitel simulator are added in T0.2 with a single
  command; nothing else is needed for this scaffold.

## Getting started

```sh
npm ci
cp .env.example .env      # then adjust the values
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

## Testing and checks

```sh
npm run lint              # ESLint and Prettier
npm run typecheck         # tsc, no output
npm test                  # unit tests (src/**/*.test.ts, tests/**/*.test.ts)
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
