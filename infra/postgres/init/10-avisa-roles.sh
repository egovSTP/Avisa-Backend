#!/bin/sh
# Creates the Avisa database and its two roles. The postgres image runs this once,
# on the first start with an empty data volume (npm run infra:reset to run it again).
#
#   avisa_migrator  owns the database and its schemas; used only by migrations.
#   avisa_app       LOGIN, NOSUPERUSER, data privileges only (SELECT, INSERT, UPDATE,
#                   DELETE on tables, use of sequences); used by the API and the workers.
#                   It cannot create, alter or drop anything, nor create temp tables.
#
# Also creates <db>_shadow, owned by avisa_migrator, for Prisma Migrate's shadow
# database, so the migrator does not need CREATEDB.
#
# The privileges inside the database are in ../sql/database-setup.sql, mounted at
# /avisa/sql, which the integration tests also run.
set -eu

: "${AVISA_DB_NAME:?}" "${AVISA_MIGRATOR_PASSWORD:?}" "${AVISA_APP_PASSWORD:?}"

psql --no-psqlrc -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  --set=db="$AVISA_DB_NAME" \
  --set=shadow_db="${AVISA_DB_NAME}_shadow" \
  --set=migrator_password="$AVISA_MIGRATOR_PASSWORD" \
  --set=app_password="$AVISA_APP_PASSWORD" <<'SQL'
CREATE ROLE avisa_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'migrator_password';
CREATE ROLE avisa_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  PASSWORD :'app_password';

CREATE DATABASE :"db" OWNER avisa_migrator;
CREATE DATABASE :"shadow_db" OWNER avisa_migrator;

-- Only the roles named here may connect; nobody else gets TEMP or CREATE.
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
REVOKE ALL ON DATABASE :"shadow_db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO avisa_app;

\connect :"db"

-- Shared with the integration tests (mounted from infra/postgres/sql).
\i /avisa/sql/database-setup.sql
SQL

echo "avisa: database \"$AVISA_DB_NAME\" with roles avisa_migrator and avisa_app created"
