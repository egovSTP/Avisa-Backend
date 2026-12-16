# Runbook

Operating Avisa in staging and production (T4.4). How it is installed and released is in
[deployment.md](deployment.md); the VM names (`app1`, `app2`, `db`, `lb`, `monitoring`)
are the ones defined there. Every alert links to a section of this page.

Commands below run from `/opt/avisa` on the VM named. On the application VMs,
`dc` stands for `docker compose -f deploy/app/compose.yml`. The CLIs run inside the
running containers, with their configuration: `dc exec worker node dist/cli/<name>.js`.

Two rules hold everywhere:

- Never paste a recipient, a message body, an API key or a secret into a ticket, a chat or
  a log. Ids, error codes and key prefixes are fine.
- Every change to a secret file is made on **both** application VMs, then the services are
  restarted one VM at a time.

## Start and stop

| What                                 | Where          | Command                                                                 |
| ------------------------------------ | -------------- | ----------------------------------------------------------------------- |
| Start or update API and worker       | `app1`, `app2` | `dc up -d --wait`                                                       |
| Stop the API only                    | one app VM     | `dc stop api`                                                           |
| Stop the worker only                 | one app VM     | `dc stop worker`                                                        |
| Restart after a configuration change | one app VM     | `dc up -d --wait --force-recreate`                                      |
| State and health                     | one app VM     | `dc ps` (the `STATUS` column shows `healthy`)                           |
| Logs                                 | one app VM     | `dc logs --since 30m api worker`                                        |
| Database                             | `db`           | `docker compose -f deploy/db/compose.yml up -d --wait` / `stop`         |
| Monitoring                           | `monitoring`   | `docker compose -f deploy/monitoring/compose.yml up -d --wait` / `stop` |

`stop` sends SIGTERM: the API finishes the requests it is answering, the worker finishes
the job it holds, both within 30 s. A job interrupted harder than that (a crash, `docker
kill`, a VM losing power) is taken again by the other worker after pg-boss's expiry;
nothing is sent twice, because a retry reuses the same provider reference (CLAUDE.md rule 4).

The containers restart by themselves after a crash or a reboot (`restart:
unless-stopped`). They do **not** restart after `docker stop` or `docker kill`: Docker
treats both as an operator's choice. After a failover test, start them again with
`dc up -d --wait`.

To take a whole VM out (maintenance): `dc stop api worker` on it. The load balancer stops
sending it requests after two failures (`max_fails=2`, 10 s); to do it before, comment its
`server` line in `/etc/nginx/conf.d/avisa-lb.conf` and `nginx -s reload` on `lb`. Avisa
keeps working on the other VM; `AvisaInstanceDown` fires for the stopped one, which is
expected (silence it in Alertmanager for the maintenance window).

## Scale

Two API instances and two workers is the baseline: one of each may fail without stopping
anything. To add capacity:

- **More API instances**: a new application VM installed like `app1`
  ([deployment.md](deployment.md#first-installation), step 3, without the migration), its
  address added to the `upstream` in `avisa-lb.conf` and to
  `deploy/monitoring/targets/api.yml` and `worker.yml`. Prometheus reloads the target files
  by itself.
- **More delivery throughput**: more worker instances, the same way. Workers share the
  queues in PostgreSQL. SMS throughput is bound by Unitel; e-mail throughput by the shared
  rate gate (ADR 0007), which does not grow with the number of workers.
- **Database connections**: each instance opens `DATABASE_POOL_MAX` connections (the
  worker one more for `/metrics`). Check the sum against PostgreSQL's `max_connections`
  (100 by default) before adding instances.

Scaling down is the reverse: remove the VM from the load balancer and from the targets
first, then `dc down` on it.

## Instance down

Alert `AvisaInstanceDown` (one instance) or `AvisaServiceDown` (every instance of the API
or of the worker).

1. On the VM: `dc ps`. If the container is `exited`, `dc logs --tail 200 <service>`: a
   configuration error at start-up names the variable (in Portuguese, e.g. "Configuração
   inválida"). Fix `/etc/avisa/avisa.env`, then `dc up -d --wait`.
2. If the container is running but `unhealthy`, `curl -s http://<address>:4000/health/ready`
   (or `:4001/health/ready` for the worker) shows which dependency fails: usually the
   database. Check `db` (`docker compose -f deploy/db/compose.yml ps`, disk space).
3. If the container is healthy but Prometheus cannot scrape it: the firewall (4000, 4001
   from `monitoring`), or a `METRICS_TOKEN` that differs from
   `deploy/monitoring/secrets/metrics-token` (the target shows `401`).
4. `AvisaServiceDown` for the API means State systems get errors from the PDI. For the
   worker it means nothing is delivered; notifications keep being accepted and queued, and
   leave as soon as one worker is back.

`AvisaMetricsSourceDown` means one instance cannot read part of its metrics (the queues,
webhooks, usage or the e-mail gate). Delivery is not affected; the instance's log has a
warning naming the source.

## Queue growing

Alert `AvisaQueueGrowing`: more than 20 jobs ready to run in a queue, and the number
still growing, for 10 minutes. Workers are not keeping up, or not taking jobs at all.

1. Are workers up? `AvisaServiceDown` would fire too; see [Instance down](#instance-down).
2. Is the provider answering? Check for [Provider unreachable](#provider-unreachable). An
   outage puts deliveries into retries (state `deferred` in `avisa_queue_jobs`), not into
   `ready`; a slow provider keeps them `ready`.
3. For `deliver-email`: the rate gate holds them on purpose when the SMTP server's limit is
   reached (ADR 0007). `avisa_email_rate_waiting` and `avisa_email_rate_cooling_down` say
   so; `AvisaEmailBacklog` fires when it lasts. The queue drains as the limit allows.
4. A burst from one system (a campaign) drains by itself. `avisa_daily_limit_usage_ratio`
   shows who sent it.
5. If none of these, add a worker ([Scale](#scale)).

## Delivery failure rate

Alert `AvisaDeliveryFailureRateHigh`: over 10 % of a channel's deliveries failed in the
last 15 minutes. Look at the error codes first:

```sql
SELECT channel, last_error, count(*) FROM deliveries
 WHERE status = 'failed' AND failed_at > now() - interval '1 hour'
 GROUP BY 1, 2 ORDER BY 3 DESC;
```

(Read-only, as `avisa_backup` or any read role.) Codes from the provider for invalid
numbers or addresses are the sender's problem; tell the system's owner. Codes for an
outage (`UNITEL_HTTP_503`, `UNITEL_CONNECT_TIMEOUT`, `UNITEL_CONNECTION_LOST`,
`SMTP_CONNECTION`, `SMTP_TIMEOUT`, ...) mean the
provider was down longer than the retries lasted: once it is back, [replay
them](#replay-failed-deliveries).

## Provider unreachable

Alert `AvisaProviderUnreachable` (no instance reaches Unitel or the SMTP server) or
`AvisaProviderUnreachableFromInstance` (one instance cannot).

The probe opens a connection to the provider every 30 s; it does not log in or send.

1. From the worker VM: `docker compose -f deploy/app/compose.yml exec worker node -e
"require('net').connect(587,'<SMTP host>').on('connect',()=>{console.log('ok');process.exit()}).on('error',e=>{console.log(e.code);process.exit(1)})"`
   (port 443 and Unitel's host for SMS). A timeout is the network or the firewall; a
   refusal is the provider.
2. From one instance only: that VM's route, DNS or firewall.
3. From all: call Unitel's support (SMS) or INIC's mail team (SMTP). Deliveries wait in
   retries with growing delays; with the default settings (5 attempts, 30 s doubling) the
   retries run out after about 10 minutes and the delivery fails.
4. After the outage: check [Delivery failure rate](#delivery-failure-rate); deliveries
   whose retries ran out are `failed` and can be [replayed](#replay-failed-deliveries).

An authentication failure (a wrong password or token) is not "unreachable": deliveries
fail with an authentication error code (`UNITEL_HTTP_401`, `SMTP_AUTH_535`). See [Rotate credentials](#rotate-credentials).

## E-mail backlog

Alert `AvisaEmailBacklog`: e-mails have been waiting for the rate gate for a long time.
The SMTP server's hourly limit is the bottleneck (ADR 0007). If the backlog is expected (a
campaign), let it drain. If the server's limit was raised, update `EMAIL_RATE_LIMIT_PER_HOUR` in
`avisa.env` on both VMs and restart the workers. If the gate is cooling down
(`avisa_email_rate_cooling_down` = 1), the server refused mail for being over its limit;
it resumes on its own.

## Daily limits

Alerts `AvisaDailyLimitNear` (80 % of a system's daily limit on a channel) and
`AvisaDailyLimitReached`. Above the limit, the API refuses that system's notifications
with 429 until midnight UTC (São Tomé's time). Tell the system's owner; if the volume is
legitimate, raise its limit with the admin CLI or the admin panel (`dc exec api node
dist/cli/admin.js system ...`).

## Webhooks behind

Alert `AvisaWebhookBacklogOld`: a status webhook has been pending for over an hour. The
system's endpoint is not answering, or answers with an error. Avisa keeps retrying; after
the last attempt the dispatch moves to the `webhook-dead` queue. Tell the system's owner
(the endpoint is theirs). Deliveries are not affected: the system can always read the
status with `GET /notifications/{id}`.

## Inbox real time

Alert `AvisaInboxListenerDown`: one API instance has lost its `LISTEN avisa_inbox`
connection to PostgreSQL for 5 minutes (`avisa_inbox_listener_up` is 0). Nothing is lost:
the items are in the inbox, and the people connected to that instance see them in the list
and receive them on the stream as soon as the connection is back (every stream catches
up). Until then their streams show nothing new.

1. The instance retries by itself (1 s, then up to every 30 s). Its log says
   `inbox listener lost its database connection; reconnecting` with the error.
2. If the database is reachable from the instance but the connection keeps failing, look
   for `max_connections` reached: each API instance holds one extra connection for this.
3. If it does not recover, restart the instance ([Start and stop](#start-and-stop)): its
   streams end and their clients reconnect to the other instance.

`avisa_inbox_streams_open` (per instance) shows how many people are connected;
`avisa_inbox_stream_events_total` what was pushed.

## Replay failed deliveries

After an outage that outlasted every retry, deliveries the provider never took can be sent
again (ADR 0008). The CLI sets each one back from `failed` to `queued`, stores that as an
event of kind `replayed` with the operator and the reason, and enqueues it. A webhook tells
the system its notification is queued again.

It refuses, and lists, deliveries it must not replay:

| Reason                 | Why                                                                                     |
| ---------------------- | --------------------------------------------------------------------------------------- |
| `provider-may-have-it` | it has a provider reference, or an attempt whose answer was lost: it may have been sent |
| `content-purged`       | the message was deleted after the retention period                                      |
| `system-not-active`    | the system was suspended or retired since                                               |
| `suppressed`           | the recipient is on the suppression list (bounces, complaints)                          |

1. Find the window and the error codes ([Delivery failure rate](#delivery-failure-rate)).
2. Dry run. It changes nothing and prints what it would do:

   ```sh
   dc exec worker node dist/cli/replay-deliveries.js \
     --since 2026-12-20T08:00Z --until 2026-12-20T10:00Z \
     --channel sms --error UNITEL_HTTP_503,UNITEL_CONNECT_TIMEOUT
   ```

   Other filters: `--system <slug>`, `--limit` (500 by default, 5000 at most).

3. If the list is right, run it again with `--execute --reason "<incident reference>"`
   (and `--operator <name>` if the VM's user is shared). The reason is stored; write the
   incident's number, not a description of the people concerned.
4. Watch the queue drain (`avisa_queue_jobs`) and the deliveries leave `queued`.

Replay at most once per incident. A delivery that fails again after a replay can be
replayed again, but look at why first.

## Rotate credentials

The secrets are in `/etc/avisa/avisa.env` on both application VMs (deployment.md lists
them). The general procedure: edit the file on `app1` and `app2`, then `dc up -d --wait
--force-recreate` on `app1`, check, then on `app2`. The API and the workers keep running
on the other VM meanwhile.

### Unitel

Unitel issues a new password (`UNITEL_PASSWORD`) or new sender tokens
(`UNITEL_SENDER_<KEY>_CLIENT_ID`, `_TOKEN`). The old ones usually stop working when Unitel
switches; agree on a time with them.

1. At the agreed time, update the values on both VMs.
2. Recreate the workers (only the workers send): `dc up -d --wait --force-recreate worker`
   on `app1`, then `app2`.
3. Send a test SMS to a team phone from a test system and check that it reaches `sent`.
   SMS that failed with an authentication error in between can be
   [replayed](#replay-failed-deliveries).

### SMTP

`SMTP_PASSWORD` (the default sender) or `<REF>_PASSWORD` (a sender with its own login,
`email_senders.credential_ref`); `BOUNCE_IMAP_PASSWORD` for the bounce mailbox. Same steps
as Unitel. A worker reads each login when it first needs it, so a recreated worker uses the
new password at once.

### Webhook signing secrets

Each system has its own signing secret. Rotation keeps the old one signing alongside the
new one for a grace period, so the system can switch without losing webhooks:

```sh
dc exec worker node dist/cli/webhook-secrets.js rotate <system> --grace-hours 24
```

The new secret is printed once: give it to the system's owner through a secure channel
(never by e-mail in clear). After the grace period the old secret stops signing. The admin
panel offers the same. `list <system>` shows the prefixes and expiries; `revoke <prefix>`
stops a leaked secret at once.

`WEBHOOK_SECRETS_KEY`, the key that encrypts those secrets in the database, cannot be
rotated in place yet: changing it makes the stored secrets unreadable. If it leaks,
replace it and issue a new secret for every system (`webhook-secrets issue`); record it
for a follow-up task.

### Other secrets

| Secret                    | Effect of rotating                                                                                              |
| ------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `METRICS_TOKEN`           | Update `deploy/monitoring/secrets/metrics-token` at the same time; scrapes fail (401) in between.               |
| `PDI_GATEWAY_SECRET`      | Agree a time with the PDI team, who change the "Add Header" policy (pdi.md). Requests fail with 403 in between. |
| `SESSION_SECRET`          | Every person is signed out of the admin panel.                                                                  |
| `AUTENTICA_CLIENT_SECRET` | Issued by Autentica's team; update when they do.                                                                |
| Database passwords        | `ALTER ROLE ... PASSWORD` on `db`, then the URLs in `avisa.env`, `migrate.env`, `backup.env`.                   |
| `RECIPIENT_HASH_KEY`      | Do not rotate: recipient lookups by hash stop matching older records.                                           |

An API key of a State system is not a server secret: the system's owner rotates it in the
admin panel (or `api-keys.js`).

## Backups

`avisa-backup.timer` on `db` takes a `pg_dump` every night at 01:30 UTC into
`/var/backups/avisa` (14 days kept, and a copy off-site if configured).
`avisa-restore-test.timer` restores the newest dump into a scratch database every Sunday
and checks it.

- Last backup: `systemctl status avisa-backup`, or `cat /var/backups/avisa/last-success`.
- A failed run: `journalctl -u avisa-backup -n 50` or `-u avisa-restore-test`.
- On demand (before a release): `systemctl start avisa-backup`.

The dumps hold personal data (recipients, message content not yet purged): they stay on
`db` and the off-site target, both root-only, and are encrypted for off-site if
`BACKUP_GPG_RECIPIENT` is set (data-protection.md).

## Restore from backup

Only after a loss of the database (a disk failure, a mistaken delete). Restoring takes the
database back to the time of the dump: notifications accepted after it are lost from
Avisa (their systems still have their own records and may resend them with the same
Idempotency-Key, which Avisa will then accept as new).

1. **Stop writers.** On both app VMs: `dc stop api worker`. The PDI answers 502 meanwhile.
2. **Choose the dump.** `ls -lt /var/backups/avisa` on `db` (or fetch it from off-site and
   decrypt with `gpg --decrypt`). Check it: `avisa-restore-test.sh <dump>` must end with
   `OK`.
3. **Keep the damaged database** if there is one: `ALTER DATABASE avisa RENAME TO
avisa_damaged_<date>;` (as `postgres`).
4. **Restore**, on `db`, as `postgres` (`pg` stands for `docker compose -f
deploy/db/compose.yml exec -T postgres`):

   ```sh
   pg psql -U postgres -c "CREATE DATABASE avisa OWNER avisa_migrator;" \
     -c "REVOKE ALL ON DATABASE avisa FROM PUBLIC;" \
     -c "GRANT CONNECT ON DATABASE avisa TO avisa_app, avisa_backup;"
   pg pg_restore -U postgres -d avisa --exit-on-error < /var/backups/avisa/<dump>
   ```

   The dump keeps owners, grants and default privileges, so the roles must exist (they do
   on the same server; on a new server, start it with `deploy/db/compose.yml` first, which
   creates them, then `DROP DATABASE avisa` before the steps above). The database-level
   grants are not in a dump: the first command sets them.

5. **Check**: `docker compose -f deploy/app/compose.yml --profile migrate run --rm
migrate` on `app1` must say there is nothing to apply (or apply the migrations of a
   release newer than the dump).
6. **Start**: `dc up -d --wait` on `app1`, then `app2`. Send a test notification.
7. Deliveries that were `queued` in the dump are delivered again by the workers. Some may
   have been sent before the loss: the provider references in the dump prevent a resend
   only for deliveries whose `sent` was in the dump. Report the window to the systems'
   owners.

Practise this on staging once per quarter, with production's newest dump copied over
(staging is as protected as production for that).

## Failover test

The acceptance test of T4.4: a burst of 100 SMS through the load balancer while one API
instance and one worker instance are killed. It passes when every notification was
accepted once, every delivery left `queued`, and no SMS went to the provider twice.

### On staging

Staging's Unitel is the simulator or a test account with test numbers; never run it
against production.

1. A test system with an SMS sender and an API key, issued once:
   `dc exec api node dist/cli/admin.js system create failover ...` and
   `dc exec api node dist/cli/api-keys.js issue failover failover-test`.
2. From an operator machine with a checkout of the release and access to the load balancer
   and the VMs over SSH:

   ```sh
   export FAILOVER_API_KEY=...            # the key, from step 1
   export PDI_GATEWAY_SECRET=...          # staging's, from avisa.env
   export FAILOVER_DATABASE_URL=...       # optional: staging's avisa_backup URL
   npx tsx scripts/failover-test.ts --url https://avisa-api-staging.inic.internal \
     --kill-api "ssh app1 docker kill avisa-api-1" \
     --kill-worker "ssh app2 docker kill avisa-worker-1"
   ```

3. It prints the counts and `PASS` or `FAIL` (exit status 0 or 1). Keep the output in the
   release's ticket.
4. Start the killed containers again: `dc up -d --wait` on `app1` and `app2`.

### On one machine (rehearsal)

[deploy/rehearsal/](../deploy/rehearsal) runs the same topology locally: PostgreSQL, two
API instances, two workers, Nginx and the Unitel simulator, with test values only.

```sh
sh deploy/rehearsal/rehearse.sh build     # both images from this checkout
sh deploy/rehearsal/rehearse.sh up
sh deploy/rehearsal/rehearse.sh failover  # seeds a test system, runs the test
sh deploy/rehearsal/rehearse.sh down      # deletes everything
```

The rehearsal also checks that the simulator received each SMS once.
