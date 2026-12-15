#!/bin/sh
# avisa_backup: reads every table for pg_dump (pg_read_all_data, BYPASSRLS) and writes nothing.
# Run by the postgres image once, after 10-avisa-roles.sh, on an empty data volume.
# On an existing server, run the same statements as a superuser (docs/deployment.md).
set -eu

: "${AVISA_DB_NAME:?}" "${AVISA_BACKUP_PASSWORD:?}"

psql --no-psqlrc -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  --set=db="$AVISA_DB_NAME" \
  --set=backup_password="$AVISA_BACKUP_PASSWORD" <<'SQL'
-- BYPASSRLS: template_versions has row-level security; without it pg_dump fails, or with
-- --enable-row-security silently leaves rows out of the backup.
CREATE ROLE avisa_backup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS
  PASSWORD :'backup_password';
GRANT pg_read_all_data TO avisa_backup;
GRANT CONNECT ON DATABASE :"db" TO avisa_backup;
SQL

echo "avisa: role avisa_backup created"
