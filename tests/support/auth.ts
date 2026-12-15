/**
 * Test helpers for authentication.
 *
 * - System API keys: real keys (generateApiKey) held in memory by fakeApiKeyLookup,
 *   for middleware tests. The SQL repository is tested against PostgreSQL.
 * - Autentica tokens: valid and invalid access tokens minted with a local key pair,
 *   and the matching key set.
 *
 *   const autentica = await createSigner('autentica-key');
 *   const token = await mintToken(autenticaUserClaims(), { signer: autentica });
 *   const expired = await mintToken(autenticaUserClaims(), { signer: autentica, expiresIn: -300 });
 *
 * Nothing here ever talks to the real PDI or Autentica.
 */
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type CryptoKey,
  type JSONWebKeySet,
  type JWK,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';
import type { Authenticators } from '../../src/auth/authenticators.js';
import type { ApiKeyAuthConfig, AutenticaAuthConfig, RoleConfig } from '../../src/auth/config.js';
import type { Principal } from '../../src/auth/principal.js';
import { generateApiKey } from '../../src/modules/api-keys/keys.js';
import type {
  ApiKeyLookup,
  ApiKeyMatch,
  SystemRecord,
} from '../../src/modules/api-keys/repository.js';

export const TEST_AUTENTICA_ISSUER = 'https://autentica.test/realms/gov';
export const TEST_AUTENTICA_CLIENT = 'avisa';
export const TEST_ROLES: RoleConfig = {
  admin: 'avisa-admin',
  institutionManager: 'avisa-institution-manager',
};

// --- System API keys -----------------------------------------------------------------

export const GOVPAY: SystemRecord = {
  id: '01938a52-0000-7000-8000-000000000001',
  name: 'govpay',
  institutionId: 'inst-financas',
  status: 'active',
  autenticaClientId: 'govpay-portal',
};

export function testApiKeyConfig(overrides: Partial<ApiKeyAuthConfig> = {}): ApiKeyAuthConfig {
  return { header: 'x-api-key', headerLabel: 'X-API-Key', ...overrides };
}

export interface TestApiKey {
  key: string;
  prefix: string;
  keyId: string;
}

export interface FakeApiKeyLookup extends ApiKeyLookup {
  /** Issues a key for the system; options set its state. */
  add(
    system: SystemRecord,
    options?: { revokedAt?: Date | null; expiresAt?: Date | null },
  ): TestApiKey;
  /** Key ids passed to markUsed, in order. */
  used: string[];
}

/** API keys in memory, with the same lookup-by-hash contract as the SQL repository. */
export function fakeApiKeyLookup(): FakeApiKeyLookup {
  const byHash = new Map<string, ApiKeyMatch>();
  let next = 1;
  const used: string[] = [];
  return {
    used,
    add(system, options = {}) {
      const generated = generateApiKey();
      const keyId = `key-${String(next++)}`;
      byHash.set(generated.hash, {
        keyId,
        prefix: generated.prefix,
        revokedAt: options.revokedAt ?? null,
        expiresAt: options.expiresAt ?? null,
        system,
      });
      return { key: generated.key, prefix: generated.prefix, keyId };
    },
    findByHash(hash) {
      return Promise.resolve(byHash.get(hash) ?? null);
    },
    markUsed(keyId) {
      used.push(keyId);
      return Promise.resolve();
    },
  };
}

/** A well-formed key that was never issued. */
export function unknownApiKey(): string {
  return generateApiKey().key;
}

// --- Autentica tokens ----------------------------------------------------------------

export interface TestSigner {
  kid: string;
  alg: 'RS256';
  privateKey: CryptoKey;
  publicJwk: JWK;
}

/** A fresh RSA key pair. Two signers with the same kid stand for a forged key. */
export async function createSigner(kid = 'test-key'): Promise<TestSigner> {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
  return { kid, alg: 'RS256', privateKey, publicJwk };
}

/** What a JWKS endpoint would serve for these signers. */
export function jwksOf(...signers: TestSigner[]): JSONWebKeySet {
  return { keys: signers.map((signer) => signer.publicJwk) };
}

/** For apps whose tests never present a person's token: any lookup fails as unreachable. */
export function unusedKeySet(): JWTVerifyGetKey {
  return () => Promise.reject(new Error('no Autentica key set in this test'));
}

/** A key set in memory, in place of remoteKeySet(url). */
export function keySetOf(...signers: TestSigner[]): JWTVerifyGetKey {
  return createLocalJWKSet(jwksOf(...signers));
}

export interface MintOptions {
  signer: TestSigner;
  /** Default: the test Autentica realm; null leaves iss out. */
  issuer?: string | null;
  audience?: string;
  /** Seconds from now; negative for a token that has already expired; null for none. */
  expiresIn?: number | null;
  /** Default true. */
  withKid?: boolean;
}

export async function mintToken(claims: JWTPayload, options: MintOptions): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = options.expiresIn === undefined ? 300 : options.expiresIn;
  const issuer = options.issuer === undefined ? TEST_AUTENTICA_ISSUER : options.issuer;
  const jwt = new SignJWT(claims)
    .setProtectedHeader({
      alg: options.signer.alg,
      typ: 'JWT',
      ...(options.withKid === false ? {} : { kid: options.signer.kid }),
    })
    .setIssuedAt(expiresIn !== null && expiresIn < 0 ? now + expiresIn - 300 : now);
  if (issuer !== null) jwt.setIssuer(issuer);
  if (options.audience !== undefined) jwt.setAudience(options.audience);
  if (expiresIn !== null) jwt.setExpirationTime(now + expiresIn);
  return jwt.sign(options.signer.privateKey);
}

/** A person's Autentica access token, as Avisa-Frontend sends it. */
export function autenticaUserClaims(overrides: JWTPayload = {}): JWTPayload {
  return {
    sub: '0b7e9f3a-2c4d-4e6f-8a1b-9c0d1e2f3a4b',
    typ: 'Bearer',
    azp: TEST_AUTENTICA_CLIENT,
    preferred_username: 'joao.admin',
    realm_access: { roles: ['offline_access'] },
    resource_access: { [TEST_AUTENTICA_CLIENT]: { roles: [TEST_ROLES.admin] } },
    ...overrides,
  };
}

export function testAutenticaConfig(
  overrides: Partial<AutenticaAuthConfig> = {},
): AutenticaAuthConfig {
  return {
    issuer: TEST_AUTENTICA_ISSUER,
    clientId: TEST_AUTENTICA_CLIENT,
    algorithms: ['RS256'],
    clockToleranceSeconds: 30,
    serviceAccountPrefix: 'service-account-',
    claims: {
      institutionId: ['institutionId', 'institution_id'],
      institutionName: ['institutionName', 'institution_name'],
    },
    ...overrides,
  };
}

// --- Feature tests -------------------------------------------------------------------

/** The system principal apiKeyAuth gives GOVPAY. */
export function govpayPrincipal(apiKeyPrefix = 'avisa_test0000'): Principal {
  return {
    kind: 'system',
    systemId: GOVPAY.id,
    systemName: GOVPAY.name,
    institutionId: GOVPAY.institutionId,
    apiKeyPrefix,
  };
}

/** Authenticators that let every request in as the given principal: for feature tests. */
export function fakeAuthenticators(principal: Principal): Authenticators {
  const pass: Authenticators['pdi'] = (req, _res, next) => {
    req.principal = principal;
    next();
  };
  return { pdi: pass, frontend: pass, me: pass };
}
