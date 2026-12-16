import { institutionApiClient, PAGE_LIMIT, type InstitutionApiConfig } from './client.js';

const config: InstitutionApiConfig = {
  baseUrl: 'https://pdi.test/search/1.0.0',
  tokenUrl: 'https://autentica.test/realms/gov/protocol/openid-connect/token',
  consumerKey: 'consumer-key',
  consumerSecret: 'consumer-secret',
  apiKey: 'partner-api-key',
  timeoutMs: 1_000,
};

interface Call {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function page(items: unknown[], meta: { page: number; total: number; totalPages: number }) {
  return json(200, {
    success: true,
    message: 'ok',
    data: { data: items, meta: { limit: PAGE_LIMIT, ...meta } },
  });
}

function institution(id: string, extra: Record<string, unknown> = {}) {
  // The real API answers in upper case; the client keeps statuses in lower case.
  return { id, name: `Instituição ${id}`, status: 'ACTIVE', codeUG: null, ...extra };
}

/** A fake fetch: answers the token endpoint itself, and list pages from `pages`. */
function fakeFetch(listAnswers: (() => Response)[], tokens: { expiresIn?: number } = {}) {
  const calls: Call[] = [];
  let issued = 0;
  const fn = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({
      url,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: init?.body,
    });
    if (url === config.tokenUrl) {
      issued += 1;
      return Promise.resolve(
        json(200, { access_token: `token-${String(issued)}`, expires_in: tokens.expiresIn ?? 300 }),
      );
    }
    const answer = listAnswers.shift();
    if (answer === undefined) throw new Error(`unexpected call to ${url}`);
    return Promise.resolve(answer());
  };
  return { fetch: fn, calls };
}

describe('institutionApiClient', () => {
  it('reads every page with the token and the API key', async () => {
    const { fetch, calls } = fakeFetch([
      () =>
        page([institution('a', { codeUG: ' 101 ', ministryName: '' }), institution('b')], {
          page: 1,
          total: 3,
          totalPages: 2,
        }),
      () => page([institution('c')], { page: 2, total: 3, totalPages: 2 }),
    ]);
    const list = await institutionApiClient(config, { fetch }).listAll();
    expect(list).toEqual([
      { id: 'a', name: 'Instituição a', status: 'active', codeUg: '101', ministryName: null },
      { id: 'b', name: 'Instituição b', status: 'active', codeUg: null, ministryName: null },
      { id: 'c', name: 'Instituição c', status: 'active', codeUg: null, ministryName: null },
    ]);

    const [token, first, second] = calls;
    expect(token?.headers.authorization).toBe(
      `Basic ${Buffer.from('consumer-key:consumer-secret').toString('base64')}`,
    );
    expect(token?.body).toBe('grant_type=client_credentials');
    expect(first?.url).toBe(
      'https://pdi.test/search/1.0.0/api/v1/partner/institutions?page=1&limit=100',
    );
    expect(first?.headers).toMatchObject({
      authorization: 'Bearer token-1',
      'x-api-key': 'partner-api-key',
    });
    expect(second?.url).toContain('page=2');
    // One token for both pages.
    expect(calls.filter((c) => c.url === config.tokenUrl)).toHaveLength(1);
  });

  it('reuses the token until shortly before it expires', async () => {
    let clock = 0;
    const one = () => page([institution('a')], { page: 1, total: 1, totalPages: 1 });
    const { fetch, calls } = fakeFetch([one, one, one], { expiresIn: 60 });
    const client = institutionApiClient(config, { fetch, now: () => clock });
    await client.listAll();
    clock = 29_000;
    await client.listAll();
    clock = 31_000;
    await client.listAll();
    const bearers = calls
      .filter((c) => c.url !== config.tokenUrl)
      .map((c) => c.headers.authorization);
    expect(bearers).toEqual(['Bearer token-1', 'Bearer token-1', 'Bearer token-2']);
  });

  it('fetches a new token once when the PDI refuses one', async () => {
    const { fetch, calls } = fakeFetch([
      () => json(401, {}),
      () => page([institution('a')], { page: 1, total: 1, totalPages: 1 }),
    ]);
    await expect(institutionApiClient(config, { fetch }).listAll()).resolves.toHaveLength(1);
    expect(calls.filter((c) => c.url === config.tokenUrl)).toHaveLength(2);

    const refused = fakeFetch([() => json(401, {}), () => json(401, {})]);
    await expect(institutionApiClient(config, { fetch: refused.fetch }).listAll()).rejects.toThrow(
      'institutions list answered 401 on page 1',
    );
  });

  it('refuses a list that changed while it was read', async () => {
    const { fetch } = fakeFetch([
      () => page([institution('a')], { page: 1, total: 2, totalPages: 2 }),
      () => page([institution('a')], { page: 2, total: 2, totalPages: 2 }),
    ]);
    await expect(institutionApiClient(config, { fetch }).listAll()).rejects.toThrow(
      'read 1 institutions but the API reported 2',
    );
  });

  it('refuses an answer that is not as documented, without quoting it', async () => {
    const { fetch } = fakeFetch([
      () => page([{ id: 'a', name: '' }], { page: 1, total: 1, totalPages: 1 }),
    ]);
    await expect(institutionApiClient(config, { fetch }).listAll()).rejects.toThrow(
      'institution 1 of page 1 is not as documented',
    );
  });

  it('never puts a credential in an error', async () => {
    const { fetch } = fakeFetch([() => json(500, { error: 'partner-api-key' })]);
    const error = await institutionApiClient(config, { fetch })
      .listAll()
      .then(
        () => new Error('resolved'),
        (e: unknown) => e as Error,
      );
    expect(error.message).toBe('Institutions API: institutions list answered 500 on page 1');
    for (const secret of ['consumer-secret', 'partner-api-key', 'token-1']) {
      expect(error.message).not.toContain(secret);
    }
  });
});
