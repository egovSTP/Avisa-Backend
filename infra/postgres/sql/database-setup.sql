-- Privileges inside the Avisa database, for its two roles:
--
--   avisa_migrator  owns the database and its schemas; used only by migrations.
--   avisa_app       data privileges only; used by the API and the workers.
--
-- Run as a superuser, connected to the Avisa database, after the roles exist.
-- Used by postgres/init/10-avisa-roles.sh (local infrastructure) and by the
-- integration tests (tests/integration/support/database.ts), so both match.
-- Each migration then narrows avisa_app's privileges table by table.

ALTER SCHEMA public OWNER TO avisa_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO avisa_app;

-- Whatever the migrator creates from now on, in any schema, is usable by the app
-- for data only. A new schema still needs GRANT USAGE ... TO avisa_app in its migration.
ALTER DEFAULT PRIVILEGES FOR ROLE avisa_migrator
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO avisa_app;
ALTER DEFAULT PRIVILEGES FOR ROLE avisa_migrator
  GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO avisa_app;
ALTER DEFAULT PRIVILEGES FOR ROLE avisa_migrator
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE avisa_migrator
  GRANT EXECUTE ON FUNCTIONS TO avisa_app;
