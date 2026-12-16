/**
 * npm run dev:all: the API and the worker together, from source, restarting on change,
 * in one terminal. Development only: in production they are separate services (the API
 * never sends; ADR 0001). Each line is prefixed with its process; Ctrl+C stops both, and
 * if one of them exits, the other is stopped too.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';

const require = createRequire(import.meta.url);
const tsx = require.resolve('tsx/cli');

const processes: { name: string; entry: string; colour: number }[] = [
  { name: 'api', entry: 'src/server.ts', colour: 36 },
  { name: 'worker', entry: 'src/worker.ts', colour: 35 },
];

const width = Math.max(...processes.map((p) => p.name.length));
const children: ChildProcess[] = [];
let stopping = false;

function stopAll(code: number): void {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (child.exitCode === null) child.kill();
  }
  process.exitCode = code;
}

for (const { name, entry, colour } of processes) {
  const prefix = `\x1b[${String(colour)}m${name.padEnd(width)} |\x1b[0m `;
  const child = spawn(process.execPath, [tsx, 'watch', entry], {
    stdio: ['inherit', 'pipe', 'pipe'],
    env: process.env,
  });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on('line', (line) => {
      process.stdout.write(prefix + line + '\n');
    });
  }
  child.on('exit', (code, signal) => {
    if (!stopping) {
      process.stdout.write(`${prefix}exited (${signal ?? String(code)}); stopping the others\n`);
      stopAll(code ?? 1);
    }
  });
}

process.on('SIGINT', () => {
  stopAll(0);
});
process.on('SIGTERM', () => {
  stopAll(0);
});
