/**
 * Runs the Prisma CLI of this repository (node_modules/prisma) against a test database,
 * as a child process, the way CI and a deployment run it.
 */
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const PRISMA_CLI = fileURLToPath(new URL('node_modules/prisma/build/index.js', `file:///${ROOT}`));

/** prisma migrate deploy can take a while on a cold start (engine download, first connection). */
export const PRISMA_TIMEOUT_MS = 90_000;

export interface PrismaRun {
  exitCode: number;
  output: string;
}

/**
 * Runs `prisma <args>` with MIGRATION_DATABASE_URL set (see prisma.config.ts).
 * Resolves with the exit code and the combined output; never rejects on a non-zero exit.
 */
export function runPrisma(
  args: readonly string[],
  migrationDatabaseUrl: string,
): Promise<PrismaRun> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [PRISMA_CLI, ...args],
      {
        cwd: ROOT,
        timeout: PRISMA_TIMEOUT_MS,
        env: {
          ...process.env,
          MIGRATION_DATABASE_URL: migrationDatabaseUrl,
          // No telemetry or update check from tests.
          CHECKPOINT_DISABLE: '1',
          PRISMA_HIDE_UPDATE_MESSAGE: '1',
        },
      },
      (error, stdout, stderr) => {
        const output = `${stdout}${stderr}`;
        if (error === null) {
          resolve({ exitCode: 0, output });
        } else if (typeof error.code === 'number') {
          resolve({ exitCode: error.code, output });
        } else {
          // Not an exit code: the CLI could not be started at all.
          reject(new Error(`could not run the Prisma CLI: ${error.message}`, { cause: error }));
        }
      },
    );
  });
}
