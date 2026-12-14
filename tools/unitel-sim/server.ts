/**
 * Starts the Unitel A2P simulator. Run by infra/docker-compose.yml; locally also with
 * `npx tsx tools/unitel-sim/server.ts`.
 *
 * SIM_PORT (default 4010) and the SIM_* behaviour variables in behaviour.ts configure it.
 */
import { behaviourFromEnv } from './behaviour.js';
import { createSimApp } from './app.js';

let behaviour;
try {
  behaviour = behaviourFromEnv(process.env);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

const port = Number(process.env.SIM_PORT ?? 4010);
const server = createSimApp({ behaviour }).listen(port, () => {
  process.stdout.write(
    `${JSON.stringify({
      time: new Date().toISOString(),
      event: 'started',
      port,
      sendMode: behaviour.sendMode,
      // Client ids only: never the tokens.
      accounts: behaviour.accounts === null ? null : Object.keys(behaviour.accounts),
      allowedIps: behaviour.allowedIps,
    })}\n`,
  );
});

// Stop at once on `docker compose down`, even with requests held open in timeout mode.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    server.close();
    server.closeAllConnections();
  });
}
