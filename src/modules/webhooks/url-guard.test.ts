import {
  isPublicAddress,
  resolveWebhookTarget,
  urlOrigin,
  WebhookUrlError,
  type Resolver,
  type UrlPolicy,
} from './url-guard.js';

const open: UrlPolicy = { requireHttps: false, allowedHosts: [] };
const production: UrlPolicy = { requireHttps: true, allowedHosts: [] };

/** A resolver that answers from a table, so no test touches real DNS. */
function resolver(table: Record<string, string[]>): Resolver {
  return (hostname) => {
    const addresses = table[hostname];
    if (addresses === undefined) return Promise.reject(new Error('ENOTFOUND'));
    return Promise.resolve(
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
    );
  };
}

async function refusal(promise: Promise<unknown>): Promise<WebhookUrlError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WebhookUrlError) return error;
    throw error;
  }
  throw new Error('expected a WebhookUrlError');
}

describe('isPublicAddress', () => {
  it.each([
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:10.0.0.1',
    '::ffff:7f00:1',
    '64:ff9b::a00:1',
    '2002:a00:1::1',
    'not an address',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(['8.8.8.8', '41.79.80.1', '172.32.0.1', '2001:4860:4860::8888', '::ffff:8.8.8.8'])(
    'accepts %s',
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );
});

describe('resolveWebhookTarget', () => {
  const dns = resolver({
    'govpay.gov.st': ['41.79.80.10'],
    'intranet.gov.st': ['10.20.0.5'],
    'mixed.example': ['41.79.80.11', '192.168.0.9'],
    'v6.example': ['2001:4860:4860::8888'],
  });

  it('picks a public address to connect to', async () => {
    const target = await resolveWebhookTarget('https://govpay.gov.st/avisa/estado?x=1', open, dns);

    expect(target).toMatchObject({ address: '41.79.80.10', family: 4 });
    expect(target.url.pathname).toBe('/avisa/estado');
  });

  it('accepts IPv6 hosts', async () => {
    await expect(resolveWebhookTarget('https://v6.example/', open, dns)).resolves.toMatchObject({
      family: 6,
    });
  });

  it('refuses private, loopback and link-local destinations', async () => {
    for (const url of [
      'https://intranet.gov.st/hook',
      'http://127.0.0.1:8080/',
      'http://[::1]/',
      'http://169.254.169.254/latest/meta-data',
      'http://[::ffff:10.0.0.1]/',
    ]) {
      const error = await refusal(resolveWebhookTarget(url, open, dns));
      expect(error.code).toBe('URL_NOT_ALLOWED');
      expect(error.retryable).toBe(false);
    }
  });

  it('refuses a name that resolves to a public and a private address', async () => {
    expect((await refusal(resolveWebhookTarget('https://mixed.example/', open, dns))).code).toBe(
      'URL_NOT_ALLOWED',
    );
  });

  it('lets allowlisted hosts and networks through', async () => {
    await expect(
      resolveWebhookTarget(
        'https://intranet.gov.st/hook',
        { ...open, allowedHosts: ['INTRANET.gov.st'] },
        dns,
      ),
    ).resolves.toMatchObject({ address: '10.20.0.5' });
    await expect(
      resolveWebhookTarget(
        'https://intranet.gov.st/hook',
        { ...open, allowedHosts: ['10.20.0.0/16'] },
        dns,
      ),
    ).resolves.toMatchObject({ address: '10.20.0.5' });
    await expect(
      resolveWebhookTarget('http://127.0.0.1:9000/', { ...open, allowedHosts: ['127.0.0.1'] }, dns),
    ).resolves.toMatchObject({ address: '127.0.0.1' });
    expect(
      (
        await refusal(
          resolveWebhookTarget(
            'https://intranet.gov.st/hook',
            { ...open, allowedHosts: ['10.30.0.0/16'] },
            dns,
          ),
        )
      ).code,
    ).toBe('URL_NOT_ALLOWED');
  });

  it('requires https in production', async () => {
    expect(
      (await refusal(resolveWebhookTarget('http://govpay.gov.st/', production, dns))).code,
    ).toBe('URL_NOT_ALLOWED');
    await expect(
      resolveWebhookTarget('https://govpay.gov.st/', production, dns),
    ).resolves.toBeDefined();
  });

  it('refuses other schemes and invalid URLs', async () => {
    for (const url of ['ftp://govpay.gov.st/', 'file:///etc/passwd', 'not a url']) {
      expect((await refusal(resolveWebhookTarget(url, open, dns))).code).toBe('URL_NOT_ALLOWED');
    }
  });

  it('reports a host that does not resolve as retryable', async () => {
    const error = await refusal(resolveWebhookTarget('https://nowhere.example/', open, dns));

    expect(error.code).toBe('DNS_ERROR');
    expect(error.retryable).toBe(true);
  });

  it('never puts the URL in its messages', async () => {
    const error = await refusal(
      resolveWebhookTarget('https://intranet.gov.st/hook?token=abc123', open, dns),
    );

    expect(error.message).not.toContain('abc123');
    expect(error.message).not.toContain('intranet');
  });
});

describe('urlOrigin', () => {
  it('keeps only scheme, host and port', () => {
    expect(urlOrigin('https://govpay.gov.st:8443/avisa?token=abc')).toBe(
      'https://govpay.gov.st:8443',
    );
    expect(urlOrigin('nonsense')).toBe('(invalid URL)');
  });
});
