#!/bin/sh
# Restore test (T4.4): restores a dump into a scratch database, checks it, drops it.
# Run weekly by avisa-restore-test.timer, and by hand before trusting a backup.
#
#   avisa-restore-test.sh [dump]     default: the newest dump in BACKUP_DIR
#
#   RESTORE_ADMIN_URL     a role that may CREATE DATABASE, connected to the postgres
#                         database, e.g. postgresql://postgres:...@10.20.0.21:5432/postgres
#                         (required). Best a separate scratch server; the production
#                         server works too, off-peak.
#   RESTORE_DB            scratch database name, default avisa_restore_test
#   BACKUP_DIR, PG_IMAGE  as in avisa-backup.sh
#
# Checks: the SHA-256 matches; pg_restore restores every object without an error; every
# migration in the dump finished; the main tables and the pgboss schema are there. Prints
# the row counts it found. Exit status 0 only if all of that holds.
set -eu

: "${RESTORE_ADMIN_URL:?set RESTORE_ADMIN_URL (see /etc/avisa/backup.env)}"
BACKUP_DIR="${BACKUP_DIR:-/var/backups/avisa}"
PG_IMAGE="${PG_IMAGE:-postgres:19}"
RESTORE_DB="${RESTORE_DB:-avisa_restore_test}"
case "$RESTORE_DB" in
  *[!a-z0-9_]* | '') echo "RESTORE_DB must be lower-case letters, digits and _" >&2; exit 2 ;;
  avisa) echo "RESTORE_DB must not be the live database" >&2; exit 2 ;;
esac

dump="${1:-$(ls -1t "$BACKUP_DIR"/avisa-*.dump 2>/dev/null | head -n 1)}"
[ -n "$dump" ] && [ -f "$dump" ] || { echo "no dump found in $BACKUP_DIR" >&2; exit 1; }
echo "avisa-restore-test: $(basename "$dump")"

if [ -f "${dump}.sha256" ]; then
  (cd "$(dirname "$dump")" && sha256sum --check --status "$(basename "$dump").sha256") \
    || { echo "checksum mismatch: $(basename "$dump")" >&2; exit 1; }
else
  echo "no ${dump}.sha256: checksum not checked" >&2
fi

export RESTORE_ADMIN_URL RESTORE_DB
psql_admin() {
  docker run --rm -i --network host --env RESTORE_ADMIN_URL --env RESTORE_DB "$PG_IMAGE" \
    sh -c 'exec psql --no-psqlrc -v ON_ERROR_STOP=1 -X -q -t -A --dbname "$RESTORE_ADMIN_URL" "$@"' psql "$@"
}
# The same server, the scratch database (the URL's last path segment replaced).
psql_scratch() {
  docker run --rm -i --network host --env RESTORE_ADMIN_URL --env RESTORE_DB "$PG_IMAGE" \
    sh -c 'exec psql --no-psqlrc -v ON_ERROR_STOP=1 -X -q -t -A --dbname "${RESTORE_ADMIN_URL%/*}/${RESTORE_DB}" "$@"' psql "$@"
}

cleanup() {
  echo "DROP DATABASE IF EXISTS \"${RESTORE_DB}\" WITH (FORCE);" | psql_admin >/dev/null || true
}
trap cleanup EXIT

cleanup
echo "CREATE DATABASE \"${RESTORE_DB}\";" | psql_admin

# Without owners and grants: the scratch server need not have Avisa's roles.
docker run --rm -i --network host --env RESTORE_ADMIN_URL --env RESTORE_DB "$PG_IMAGE" \
  sh -c 'exec pg_restore --no-owner --no-acl --exit-on-error --jobs=1 --dbname "${RESTORE_ADMIN_URL%/*}/${RESTORE_DB}"' \
  < "$dump"

unfinished="$(echo "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL;" | psql_scratch)"
migrations="$(echo "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL;" | psql_scratch)"
latest="$(echo "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name DESC LIMIT 1;" | psql_scratch)"
pgboss="$(echo "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'pgboss';" | psql_scratch)"
counts="$(psql_scratch <<'SQL'
SELECT string_agg(t || '=' || n, ' ' ORDER BY t) FROM (
  SELECT 'systems' AS t, count(*) AS n FROM systems UNION ALL
  SELECT 'notifications', count(*) FROM notifications UNION ALL
  SELECT 'deliveries', count(*) FROM deliveries UNION ALL
  SELECT 'delivery_events', count(*) FROM delivery_events UNION ALL
  SELECT 'webhook_dispatches', count(*) FROM webhook_dispatches
) c;
SQL
)"

echo "avisa-restore-test: migrations=${migrations} latest=${latest} pgboss_tables=${pgboss}"
echo "avisa-restore-test: ${counts}"
[ "$unfinished" = 0 ] || { echo "the dump has ${unfinished} unfinished migration(s)" >&2; exit 1; }
[ "$migrations" -gt 0 ] || { echo "the dump has no migration" >&2; exit 1; }
[ "$pgboss" -gt 0 ] || { echo "the dump has no pgboss schema" >&2; exit 1; }
echo "avisa-restore-test: OK"
