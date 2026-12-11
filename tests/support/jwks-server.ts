/**
 * A local JWKS endpoint for tests, standing in for the PDI's or Autentica's. The keys
 * it serves can be changed, and it counts the requests it gets (to check caching).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { jwksOf, type TestSigner } from './auth.js';

/** A JWKS endpoint whose keys the test can change; counts the requests it gets. */
export interface JwksServer {
  url: URL;
  signers: TestSigner[];
  hits: number;
  close(): Promise<void>;
}

export async function startJwksServer(signers: TestSigner[]): Promise<JwksServer> {
  const state = { signers, hits: 0 };
  const server: Server = createServer((_req, res) => {
    state.hits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(jwksOf(...state.signers)));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    url: new URL(`http://127.0.0.1:${String(port)}/jwks`),
    get signers() {
      return state.signers;
    },
    set signers(value) {
      state.signers = value;
    },
    get hits() {
      return state.hits;
    },
    close: () =>
      new Promise((done) => {
        server.close(() => {
          done();
        });
      }),
  };
}
