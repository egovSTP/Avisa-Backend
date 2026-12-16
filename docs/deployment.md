# Deployment

How Avisa runs on INIC's infrastructure (T4.4), and how to install it. Day-to-day
operation is in [runbook.md](runbook.md); publishing on the PDI is in [pdi.md](pdi.md).

## Topology

Staging and production are the same, each on its own VMs:

| VM             | Runs                                                           | Reached by                                  |
| -------------- | -------------------------------------------------------------- | ------------------------------------------- |
| `app1`, `app2` | one API instance (port 4000), one worker instance (port 4001)  | the load balancer (4000), Prometheus (both) |
| `db`           | PostgreSQL 19 (port 5432), the nightly backup and restore test | `app1`, `app2`, Prometheus host             |
| `lb`           | Nginx, the internal load balancer (443)                        | the PDI gateways, Avisa-Frontend's server   |
| `monitoring`   | Prometheus (9090), Alertmanager (9093)                         | the team, from INIC's network               |

`lb` and `monitoring` may be VMs INIC already has. Nothing is reachable from the internet;
the PDI is the only way in for State systems (ADR 0003, ADR 0004).

Everything runs in Docker Compose, from the files in [deploy/](../deploy):

| File                                                              | On             |
| ----------------------------------------------------------------- | -------------- |
| [deploy/app/compose.yml](../deploy/app/compose.yml)               | `app1`, `app2` |
| [deploy/db/compose.yml](../deploy/db/compose.yml)                 | `db`           |
| [deploy/backup/](../deploy/backup)                                | `db`           |
| [deploy/nginx/avisa-lb.conf](../deploy/nginx/avisa-lb.conf)       | `lb`           |
| [deploy/monitoring/compose.yml](../deploy/monitoring/compose.yml) | `monitoring`   |

Each VM keeps a checkout of the release tag at `/opt/avisa` (the compose files refer to
`infra/postgres` and to each other by relative path).

## Images

One commit gives two images:

```sh
docker build -t avisa-backend:<version> .                          # API and workers
docker build --target migrator -t avisa-backend-migrator:<version> .  # Prisma Migrate
```

CI builds both on every change ([ci.md](ci.md)). There is no registry yet: copy them to
each VM with `docker save avisa-backend:<version> | ssh app1 docker load` (and the same for
the migrator on one VM). With a registry, set `AVISA_IMAGE` to its full name instead.

Neither image holds any configuration: every value comes from the environment.

## Configuration and secrets

Secrets live in root-only files on each VM, never in an image or in this repository:

| File (root, 0600)             | On             | Holds                                                                                        |
| ----------------------------- | -------------- | -------------------------------------------------------------------------------------------- |
| `/etc/avisa/avisa.env`        | `app1`, `app2` | everything in [.env.example](../.env.example) the API and workers need                       |
| `/etc/avisa/migrate.env`      | `app1`         | `MIGRATION_DATABASE_URL` only (avisa_migrator)                                               |
| `/opt/avisa/deploy/db/.env`   | `db`           | the database's passwords ([compose.env.example](../deploy/db/compose.env.example))           |
| `/etc/avisa/backup.env`       | `db`           | the backup and restore-test URLs ([backup.env.example](../deploy/backup/backup.env.example)) |
| `deploy/monitoring/secrets/*` | `monitoring`   | `metrics-token` (= `METRICS_TOKEN`), `smtp-password`                                         |

`/etc/avisa/avisa.env` is the same file on both application VMs. In production it must set
at least: `DATABASE_URL` (avisa_app), `AUTENTICA_*`, `FRONTEND_URL`,
`AUTENTICA_CLIENT_SECRET`, `SESSION_SECRET`, `PDI_GATEWAY_SECRET` (behind the load balancer
`PDI_ALLOWED_IPS` cannot work), `METRICS_TOKEN`, the `UNITEL_*` and `SMTP_*` and
`BOUNCE_IMAP_*` blocks, `WEBHOOK_SECRETS_KEY`, `RECIPIENT_HASH_KEY`,
`CONTENT_ENCRYPTION_KEY` (confidential messages: back it up apart, losing it loses the
unread ones; rotation in [data-protection.md](data-protection.md)), the Institutions API
trio. `NODE_ENV=production` is set by the compose file. When INIC has a vault, it renders
the same files; nothing else changes.

Staging differs only in its values: its own database, its own keys (never production's),
`UNITEL_SERIAL_PREFIX=2`, and the PDI's staging environment.

## First installation

1. **Database VM.** Install Docker. `cp deploy/db/compose.env.example deploy/db/.env`, fill
   in the passwords and `BIND_ADDRESS`, then `docker compose -f deploy/db/compose.yml up -d
--wait`. The first start creates the database and the roles `avisa_migrator`,
   `avisa_app` and `avisa_backup`. With a PostgreSQL run by INIC's DBAs instead, they run
   [infra/postgres/init/10-avisa-roles.sh](../infra/postgres/init/10-avisa-roles.sh)'s SQL,
   [database-setup.sql](../infra/postgres/sql/database-setup.sql) and
   [20-avisa-backup-role.sh](../deploy/db/init/20-avisa-backup-role.sh)'s SQL as a superuser.
   Firewall: 5432 from `app1`, `app2` only.
2. **Backups.** On `db`: write `/etc/avisa/backup.env`, then
   `cp deploy/backup/systemd/* /etc/systemd/system/ && systemctl daemon-reload &&
systemctl enable --now avisa-backup.timer avisa-restore-test.timer`. Run
   `systemctl start avisa-backup && systemctl start avisa-restore-test` once and read
   `journalctl -u avisa-restore-test`: it must end with `OK`.
3. **Application VMs.** Install Docker; load both images; write `/etc/avisa/avisa.env`
   (and `/etc/avisa/migrate.env` on `app1`); `cp deploy/app/compose.env.example
deploy/app/.env` and set the image tags and `BIND_ADDRESS`. On `app1` only:
   `docker compose -f deploy/app/compose.yml --profile migrate run --rm migrate`. Then on
   both: `docker compose -f deploy/app/compose.yml up -d --wait`. Firewall: 4000 from `lb`
   and `monitoring`; 4001 from `monitoring` only.
4. **Bootstrap** (once, from `app1`): the first institutions sync, the first system and
   its senders, its API key, as in the README's "Admin CLI":
   `docker compose -f deploy/app/compose.yml exec api node dist/cli/admin.js ...`.
5. **Load balancer.** Install [avisa-lb.conf](../deploy/nginx/avisa-lb.conf) with the
   addresses and certificate; `nginx -t && systemctl reload nginx`. Check
   `curl https://avisa-api.inic.internal/health/ready` from the PDI's network.
6. **Monitoring.** On `monitoring`: copy the `*.example` files, fill in the targets and
   alert addresses, write the two secrets, `docker compose -f deploy/monitoring/compose.yml
up -d --wait`. In the Prometheus UI (Status, Targets) all four Avisa targets are `UP`.
7. **PDI.** Hand [pdi.md](pdi.md) and the definition file to the PDI team.
8. **Failover test** on staging ([runbook.md](runbook.md#failover-test)) before production.

## Releasing a new version

1. Build both images from the release tag; load them on the VMs; update `AVISA_IMAGE` and
   `AVISA_MIGRATOR_IMAGE` in `deploy/app/.env` on both VMs.
2. Take a backup: `systemctl start avisa-backup` on `db`.
3. Migrate, once, from `app1`: `docker compose -f deploy/app/compose.yml --profile migrate
run --rm migrate`. Migrations only add to the schema between consecutive releases, so
   the instances still on the old image keep working.
4. Update one VM at a time: `docker compose -f deploy/app/compose.yml up -d --wait` on
   `app1`, check its `/health/ready` and the Prometheus targets, then `app2`. The load
   balancer moves requests to the other instance while one restarts.

A release whose notes say "stop the old workers first" (such as T3.2's e-mail rate gate)
is the exception: `docker compose stop worker` on both VMs, then update both.

The rehearsal stack ([deploy/rehearsal/](../deploy/rehearsal)) runs all of this on one
machine (two API, two workers, the LB, PostgreSQL, the Unitel simulator), for trying a
release or the runbook before staging.
