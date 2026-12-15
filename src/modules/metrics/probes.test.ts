import { once } from 'node:events';
import { createServer, type Server } from 'node:net';
import { connectionCheck, reused } from './probes.js';

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

async function listening(): Promise<number> {
  server = createServer((socket) => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  return typeof address === 'object' && address !== null ? address.port : 0;
}

test('a provider that accepts the connection is up', async () => {
  const port = await listening();
  await expect(
    connectionCheck(`http://127.0.0.1:${String(port)}/smsa2p`)(),
  ).resolves.toBeUndefined();
});

test('a provider that refuses the connection is down', async () => {
  const port = await listening();
  const closing = server;
  if (closing === undefined) throw new Error('not listening');
  closing.close();
  await once(closing, 'close');
  await expect(connectionCheck(`http://127.0.0.1:${String(port)}/`)()).rejects.toThrow();
});

test('a provider that does not answer in time is down', async () => {
  // 10.255.255.1 is not routed: the connection neither succeeds nor fails quickly.
  await expect(connectionCheck('http://10.255.255.1:81/', 200)()).rejects.toThrow('within 200 ms');
});

test('a result is reused for a while, a failure too, and then checked again', async () => {
  let clock = 0;
  let calls = 0;
  let fail = false;
  const check = reused(
    () => {
      calls += 1;
      return fail ? Promise.reject(new Error('down')) : Promise.resolve();
    },
    30_000,
    () => clock,
  );
  await check();
  await check();
  expect(calls).toBe(1);
  clock = 31_000;
  fail = true;
  await expect(check()).rejects.toThrow('down');
  await expect(check()).rejects.toThrow('down');
  expect(calls).toBe(2);
  clock = 62_000;
  fail = false;
  await check();
  expect(calls).toBe(3);
});
