/**
 * Reading the login's access token with the production key set (remoteKeySet): the
 * realm's JWKS served over HTTP by a local server. Fetching, caching and failure. Needs
 * no Docker.
 */
import { readUserAccessToken } from '../../src/auth/autentica-auth.js';
import { remoteKeySet } from '../../src/auth/verify.js';
import { TokenRejected } from '../../src/auth/verify.js';
import { ServiceUnavailableError } from '../../src/http/errors.js';
import {
  autenticaUserClaims,
  createSigner,
  mintToken,
  testAutenticaConfig,
  type TestSigner,
} from '../support/auth.js';
import { startJwksServer, type JwksServer } from '../support/jwks-server.js';
import { captureLogs } from './support/logs.js';

let autentica: TestSigner;
let jwks: JwksServer;

beforeEach(async () => {
  autentica = await createSigner('autentica-1');
  jwks = await startJwksServer([autentica]);
});

afterEach(async () => {
  await jwks.close().catch(() => undefined);
});

function reader() {
  const keys = remoteKeySet(jwks.url);
  const { logger } = captureLogs();
  return (token: string) =>
    readUserAccessToken(token, { config: testAutenticaConfig(), keys, logger });
}

describe('Autentica remote JWKS', () => {
  it('fetches the key set once and reuses it', async () => {
    const read = reader();
    for (let i = 0; i < 3; i += 1) {
      const token = await mintToken(autenticaUserClaims(), { signer: autentica });
      await expect(read(token)).resolves.toMatchObject({ userId: autenticaUserClaims().sub });
    }
    expect(jwks.hits).toBe(1);
  });

  it('refuses a token whose kid the key set does not have, without hammering the server', async () => {
    const read = reader();
    const stranger = await createSigner('unknown-kid');
    for (let i = 0; i < 3; i += 1) {
      const token = await mintToken(autenticaUserClaims(), { signer: stranger });
      await expect(read(token)).rejects.toBeInstanceOf(TokenRejected);
    }
    // First fetch, then the cooldown stops a refetch per forged kid.
    expect(jwks.hits).toBe(1);
  });

  it('is a 503 when the JWKS endpoint is down', async () => {
    const read = reader();
    await jwks.close();
    const token = await mintToken(autenticaUserClaims(), { signer: autentica });
    await expect(read(token)).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});
