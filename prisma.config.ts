/**
 * Prisma CLI configuration (migrations and client generation). Not used at run time.
 *
 * Migrations run as avisa_migrator, which owns the schema, never as avisa_app:
 *   MIGRATION_DATABASE_URL  the Avisa database, as avisa_migrator
 *   SHADOW_DATABASE_URL     <db>_shadow, as avisa_migrator (prisma migrate dev only)
 * Both are read from the environment, or from .env when it exists (see .env.example).
 */
import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

if (existsSync('.env')) {
  // Does not override variables already set in the environment.
  process.loadEnvFile('.env');
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url: process.env.MIGRATION_DATABASE_URL ?? '',
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL,
  },
});
