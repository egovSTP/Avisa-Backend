# Continuous integration

The pipeline is [.github/workflows/ci.yml](../.github/workflows/ci.yml), on GitHub
Actions, on GitHub-hosted Linux runners (`ubuntu-latest`, which have Docker). Node.js
comes from [.nvmrc](../.nvmrc), the same version as local development.

## What runs when

The whole pipeline runs on every pull request (each new push to it, too) and on every
push to `main`. A new push to a pull request cancels the run still going for it; runs
on `main` are never cancelled.

| Job (check name)                        | Needs   | What it does                                                                        |
| --------------------------------------- | ------- | ----------------------------------------------------------------------------------- |
| `Install`                               |         | `npm ci`, then caches `node_modules` for the jobs below                             |
| `Lint`                                  | Install | `npm run lint`: ESLint and Prettier                                                 |
| `Typecheck`                             | Install | `npm run typecheck`                                                                 |
| `Unit tests`                            | Install | `npm run test:coverage`; uploads the coverage report                                |
| `Integration tests (testcontainers)`    | Install | `npm run test:integration`, PostgreSQL started by Testcontainers                    |
| `Integration tests (service-container)` | Install | the same tests against the job's PostgreSQL service container                       |
| `Build`                                 | Install | `npm run build`, then exports and uploads `openapi.json` and the PDI definition     |
| `Deploy configuration`                  |         | `deploy/`: Compose files resolve, promtool, amtool, `nginx -t`                      |
| `Container image`                       |         | builds the image and the migrator, starts the API and the worker, uploads the image |
| `npm audit`                             |         | `npm audit --audit-level=high`: fails on any high or critical advisory              |
| `Secret scan`                           |         | gitleaks over the commits of the change                                             |

The jobs after `Install` run in parallel. If the `node_modules` cache is missing, a job
runs `npm ci` itself instead of failing.

**Why two integration jobs.** The test setup
([tests/integration/support/database.ts](../tests/integration/support/database.ts))
takes PostgreSQL from `TEST_DATABASE_URL` when it is set, and otherwise starts a
PostgreSQL 19 container with Testcontainers. The hosted runners have Docker, so
Testcontainers is the normal path; the service-container job keeps the other path
working for runners without Docker. Each test file creates its own database and drops
it at the end. The migration tests also create the `avisa_migrator` and `avisa_app`
roles when the server does not have them, so both jobs apply the migrations and check
privileges exactly as production has them. If the team moves to self-hosted runners
without Docker, drop the `testcontainers` entry from the matrix and from the required
checks.

**Secret scan range.** For a pull request, gitleaks scans the commits between the base
branch and the head of the pull request. For a push to `main`, it scans the pushed
commits (`before..after`). When there is no previous commit, it scans the last commit
only. Findings are redacted in the log. gitleaks is downloaded at a pinned version and
its SHA-256 is checked before it runs.

### Artifacts

Every run keeps these on its summary page (Actions, the run, Artifacts):

| Artifact                                 | Content                                        | Kept    |
| ---------------------------------------- | ---------------------------------------------- | ------- |
| `coverage-unit`                          | Jest coverage of the unit tests (lcov, HTML)   | 14 days |
| `coverage-integration-testcontainers`    | Jest coverage of the integration tests         | 14 days |
| `coverage-integration-service-container` | the same, from the service-container job       | 14 days |
| `openapi`                                | `openapi.json`, the API's OpenAPI 3.1 document | 30 days |
| `pdi-definition`                         | `avisa-1.0.0.openapi.json`, for WSO2 (pdi.md)  | 30 days |
| `container-image`                        | `avisa-backend-image.tar.gz` (`docker save`)   | 7 days  |

The container image is not pushed to any registry. To use one from a run:

```sh
gunzip -c avisa-backend-image.tar.gz | docker load    # tag: avisa-backend:<commit sha>
docker run --env-file .env avisa-backend:<sha>                         # API
docker run --env-file .env avisa-backend:<sha> node dist/worker.js     # workers
```

### On demand: E2E (staging)

`.github/workflows/e2e-staging.yml` runs `npm run test:e2e` against staging through the
PDI (T8.3): Actions → **E2E (staging)** → Run workflow. It never runs on a pull request or
a push, and it is not a required check. Its values are variables and secrets of the
`staging` environment, listed in [pdi.md](pdi.md#end-to-end-suite).

## Reproducing a job locally

All commands run from the repository root, in Git Bash on Windows or any POSIX shell,
after `npm ci`.

| Job                                     | Command                                                                                                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Install`                               | `npm ci`                                                                                                                                                                             |
| `Lint`                                  | `npm run lint` (fix formatting with `npm run format`)                                                                                                                                |
| `Typecheck`                             | `npm run typecheck`                                                                                                                                                                  |
| `Unit tests`                            | `npm run test:coverage`, report in `coverage/lcov-report/index.html`                                                                                                                 |
| `Integration tests (testcontainers)`    | `npm run test:integration` (Docker must be running)                                                                                                                                  |
| `Integration tests (service-container)` | `npm run infra:up`, then `TEST_DATABASE_URL=postgresql://postgres:<POSTGRES_PASSWORD>@localhost:<POSTGRES_PORT>/postgres npm run test:integration` with the values from `infra/.env` |
| `Build`                                 | `npm run build && npm run openapi:export` (writes `dist/openapi.json`)                                                                                                               |
| `Container image`                       | `docker build -t avisa-backend:local .`, then `docker run --rm -e DATABASE_URL=postgresql://check@localhost/check avisa-backend:local node dist/worker.js`                           |
| `Deploy configuration`                  | the `run:` steps of the job in [ci.yml](../.github/workflows/ci.yml), from the repository root (Docker must be running)                                                              |
| `npm audit`                             | `npm audit --audit-level=high`                                                                                                                                                       |
| `Secret scan`                           | with [gitleaks](https://github.com/gitleaks/gitleaks/releases) 8.30.1: `gitleaks git --log-opts="origin/main..HEAD" --redact .`                                                      |

To check the workflow file itself after changing it, run
[actionlint](https://github.com/rhysd/actionlint) (its Docker image includes
shellcheck for the `run:` scripts):

```sh
docker run --rm -v "$(pwd):/repo" -w /repo rhysd/actionlint:1.7.12
```

On Git Bash, prefix the command with `MSYS_NO_PATHCONV=1` and use `$(pwd -W)`.

## Branch protection (for the team lead)

In the repository on GitHub: **Settings → Rules → Rulesets → New ruleset → New branch
ruleset**. (Classic branch protection rules, under Settings → Branches, offer the same
settings.)

- **Ruleset name:** `main`. **Enforcement status:** Active.
- **Bypass list:** leave empty, so the rules apply to administrators too.
- **Target branches:** Add target → Include default branch (`main`).
- **Restrict deletions:** on.
- **Block force pushes:** on.
- **Require a pull request before merging:** on. This is what stops direct pushes
  to `main`.
  - Required approvals: **1**.
  - Dismiss stale pull request approvals when new commits are pushed: on.
  - Require approval of the most recent reviewable push: on.
  - Require conversation resolution before merging: on.
- **Require status checks to pass:** on.
  - Require branches to be up to date before merging: on.
  - Add each check below, with the source **GitHub Actions**:

```text
Install
Lint
Typecheck
Unit tests
Integration tests (testcontainers)
Integration tests (service-container)
Build
Container image
npm audit
Secret scan
```

The names must match exactly, including case and the text in parentheses. GitHub only
offers a check in the picker after it has run once in this repository, so open a first
pull request with the workflow before you configure the ruleset. A check that is
required but never reported (for example after a job is renamed) blocks every merge.
If you rename a job in `ci.yml`, update the ruleset in the same change.

`npm audit` is a required check on purpose. A new high or critical advisory blocks
merging until the dependency is updated, even in a pull request that did not touch
dependencies.
