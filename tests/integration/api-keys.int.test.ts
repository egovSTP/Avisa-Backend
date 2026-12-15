/**
 * System API keys against a real PostgreSQL set up like production (migrations by
 * avisa_migrator, everything else as avisa_app): issuing, the lookup the middleware
 * uses, revocation, and the full request path through createAuthenticators.
 */
import pg from 'pg';
import request from 'supertest';
import { createApp, type Feature } from '../../src/app.js';
import { createAuthenticators } from '../../src/auth/authenticators.js';
import { createPool } from '../../src/db/pool.js';
import { hashApiKey } from '../../src/modules/api-keys/keys.js';
import {
  pgApiKeyRepository,
  type ApiKeyRepository,
} from '../../src/modules/api-keys/repository.js';
import { apiKeyService, type ApiKeyService } from '../../src/modules/api-keys/service.js';
import { NotFoundError, ConflictError, ValidationError } from '../../src/http/errors.js';
import {
  testApiKeyConfig,
  testAutenticaConfig,
  TEST_ROLES,
  unusedKeySet,
} from '../support/auth.js';
import {
  DATABASE_SETUP_TIMEOUT_MS,
  startTestDatabase,
  type TestDatabase,
} from './support/database.js';
import { captureLogs } from './support/logs.js';
import { PRISMA_TIMEOUT_MS, runPrisma } from './support/prisma.js';

const INSTITUTION = 'inst-financas';
const PG_CHECK_VIOLATION = '23514';
const PG_INSUFFICIENT_PRIVILEGE = '42501';

let database: TestDatabase;
let pool: pg.Pool;
let repository: ApiKeyRepository;
let service: ApiKeyService;
let govpayId: string;

beforeAll(async () => {
  database = await startTestDatabase({ avisaRoles: true });
  if (database.roles === undefined) throw new Error('startTestDatabase did not set up the roles');
  const deploy = await runPrisma(['migrate', 'deploy'], database.roles.migratorUrl);
  if (deploy.exitCode !== 0) throw new Error(`migrate deploy failed:\n${deploy.output}`);

  const { logger } = captureLogs();
  pool = createPool({ databaseUrl: database.roles.appUrl, applicationName: 'avisa-test', logger });
  await pool.query(
    `INSERT INTO institutions (id, name, status, synced_at) VALUES ($1, 'Finanças', 'active', now())`,
    [INSTITUTION],
  );
  // The WSO2 application id is optional now: it is reference only.
  const insert = `INSERT INTO systems (name, display_name, institution_id, status)
                  VALUES ($1, $2, $3, $4::system_status) RETURNING id`;
  const systemId = async (values: unknown[]): Promise<string> => {
    const id = (await pool.query<{ id: string }>(insert, values)).rows[0]?.id;
    if (id === undefined) throw new Error('INSERT INTO systems returned no row');
    return id;
  };
  govpayId = await systemId(['govpay', 'GovPay', INSTITUTION, 'active']);
  await systemId(['sigef', 'SIGEF', INSTITUTION, 'suspended']);
  await systemId(['antigo', 'Antigo', INSTITUTION, 'retired']);

  repository = pgApiKeyRepository(pool);
  service = apiKeyService(repository);
}, DATABASE_SETUP_TIMEOUT_MS + PRISMA_TIMEOUT_MS);

afterAll(async () => {
  await pool.end().catch(() => undefined);
  await database.stop();
}, DATABASE_SETUP_TIMEOUT_MS);

describe('issuing and revoking (as avisa_app)', () => {
  it('stores the hash and the prefix, never the key', async () => {
    const issued = await service.issue({ systemName: 'govpay', label: 'produção' });

    const { rows } = await pool.query<Record<string, unknown>>(
      'SELECT * FROM system_api_keys WHERE id = $1',
      [issued.id],
    );
    expect(rows[0]).toMatchObject({
      system_id: govpayId,
      prefix: issued.prefix,
      key_hash: hashApiKey(issued.key),
      label: 'produção',
      revoked_at: null,
    });
    expect(JSON.stringify(rows[0])).not.toContain(issued.key);
  });

  it('finds a key by hash with its system, and lists keys without hashes', async () => {
    const issued = await service.issue({ systemName: 'govpay', label: 'staging' });

    expect(await repository.findByHash(hashApiKey(issued.key))).toMatchObject({
      keyId: issued.id,
      prefix: issued.prefix,
      system: { id: govpayId, name: 'govpay', institutionId: INSTITUTION, status: 'active' },
    });
    const listed = await service.list('govpay');
    expect(listed.map((key) => key.prefix)).toContain(issued.prefix);
    expect(JSON.stringify(listed)).not.toMatch(/[0-9a-f]{64}/);
  });

  it('revokes an active key once', async () => {
    const issued = await service.issue({ systemName: 'govpay', label: 'a revogar' });

    await service.revoke(issued.prefix);

    expect((await repository.findByHash(hashApiKey(issued.key)))?.revokedAt).toBeInstanceOf(Date);
    await expect(service.revoke(issued.prefix)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses unknown or retired systems, bad labels and past expiry dates', async () => {
    await expect(service.issue({ systemName: 'nao-existe', label: 'x' })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(service.issue({ systemName: 'antigo', label: 'x' })).rejects.toBeInstanceOf(
      ConflictError,
    );
    await expect(service.issue({ systemName: 'govpay', label: '  ' })).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(
      service.issue({ systemName: 'govpay', label: 'x', expiresAt: new Date('2020-01-01') }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('records the last use at most once a minute', async () => {
    const issued = await service.issue({ systemName: 'govpay', label: 'uso' });

    await repository.markUsed(issued.id);
    const first = (await repository.listForSystem(govpayId)).find((k) => k.id === issued.id);
    await repository.markUsed(issued.id);
    const second = (await repository.listForSystem(govpayId)).find((k) => k.id === issued.id);

    expect(first?.lastUsedAt).toBeInstanceOf(Date);
    expect(second?.lastUsedAt?.getTime()).toBe(first?.lastUsedAt?.getTime());
  });

  it('enforces the hash format and forbids deleting keys', async () => {
    await expect(
      pool.query(
        `INSERT INTO system_api_keys (system_id, prefix, key_hash, label)
         VALUES ($1, 'avisa_abcdefgh', 'the-key-itself', 'x')`,
        [govpayId],
      ),
    ).rejects.toMatchObject({ code: PG_CHECK_VIOLATION });
    await expect(pool.query('DELETE FROM system_api_keys')).rejects.toMatchObject({
      code: PG_INSUFFICIENT_PRIVILEGE,
    });
  });
});

describe('the exposed API with keys from PostgreSQL', () => {
  const echo: Feature = {
    basePath: '/echo',
    access: 'pdi',
    register(router) {
      router.get('/', (req, res) => {
        res.json(req.principal);
      });
    },
  };

  function app() {
    const { logger } = captureLogs();
    return createApp({
      nodeEnv: 'test',
      logger,
      readiness: [],
      authenticators: createAuthenticators({
        keys: unusedKeySet(),
        config: {
          apiKey: testApiKeyConfig(),
          autentica: testAutenticaConfig(),
          autenticaJwksUrl: new URL('http://127.0.0.1:9/never-used'),
          roles: TEST_ROLES,
        },
        apiKeys: repository,
        logger,
      }),
      features: [echo],
    });
  }

  it('accepts an issued key, refuses it once revoked', async () => {
    const issued = await service.issue({ systemName: 'govpay', label: 'pedido' });

    const ok = await request(app()).get('/echo').set('X-API-Key', issued.key);
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      kind: 'system',
      systemId: govpayId,
      apiKeyPrefix: issued.prefix,
    });

    await service.revoke(issued.prefix);
    expect((await request(app()).get('/echo').set('X-API-Key', issued.key)).status).toBe(401);
  });

  it('refuses the key of a suspended system: 403', async () => {
    const issued = await service.issue({ systemName: 'sigef', label: 'suspenso' });

    expect((await request(app()).get('/echo').set('X-API-Key', issued.key)).status).toBe(403);
  });
});
