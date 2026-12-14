import { readFileSync } from 'node:fs';
import { fieldBlocks, isHardBounce, isInvalidAddress, parseDsn } from './dsn.js';

export function fixture(name: string): Buffer {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
}

describe('parseDsn', () => {
  it('reads a hard bounce (Exim, as SiteGround sends it), with the original message', async () => {
    const dsn = await parseDsn(fixture('hard-bounce.eml'));
    expect(dsn?.sourceKey).toMatch(/^[0-9a-f]{64}$/);
    expect({ ...dsn, sourceKey: 'x' }).toEqual({
      reportingMta: 'sgp1.siteground.asia',
      recipients: [
        {
          address: 'joana.silva@example.org',
          action: 'failed',
          status: '5.1.1',
          diagnostic:
            '550 5.1.1 <joana.silva@example.org>: Recipient address rejected: User unknown in virtual mailbox table',
          remoteMta: 'mx.example.org',
        },
      ],
      originalMessageId: '<0193a7c0-0000-7000-8000-000000000001@avisa.gov.st>',
      avisaNotificationId: '0193a7c0-0000-7000-8000-0000000000aa',
      sourceKey: 'x',
    });
  });

  it('reads a delay warning (soft bounce) with the original headers only', async () => {
    const dsn = await parseDsn(fixture('soft-bounce-delayed.eml'));
    expect(dsn?.recipients).toEqual([
      {
        address: 'pedro@example.org',
        action: 'delayed',
        status: '4.4.7',
        diagnostic: null,
        remoteMta: 'mx.example.org',
      },
    ]);
    expect(dsn?.originalMessageId).toBe('<0193a7c0-0000-7000-8000-000000000002@avisa.gov.st>');
  });

  it('reads a soft failure (the server gave up on a 4.x.x)', async () => {
    const dsn = await parseDsn(fixture('soft-bounce-failed.eml'));
    expect(dsn?.recipients[0]).toMatchObject({ action: 'failed', status: '4.2.2' });
  });

  it('reads a Gmail block, folding included; addresses in lower case', async () => {
    const dsn = await parseDsn(fixture('policy-bounce-gmail.eml'));
    expect(dsn?.reportingMta).toBe('googlemail.com');
    expect(dsn?.recipients[0]).toMatchObject({
      address: 'ana.costa@gmail.com',
      action: 'failed',
      status: '5.7.1',
    });
    expect(dsn?.recipients[0]?.diagnostic).toContain('this message has been blocked.');
    expect(dsn?.originalMessageId).toBe('<rewritten-by-relay-77@relay.example.net>');
    expect(dsn?.avisaNotificationId).toBe('0193a7c0-0000-7000-8000-0000000000cc');
  });

  it('is null for mail that is not a DSN', async () => {
    await expect(parseDsn(fixture('auto-reply.eml'))).resolves.toBeNull();
    await expect(parseDsn(fixture('read-receipt.eml'))).resolves.toBeNull();
  });

  it('gives the same source key for the same report', async () => {
    const a = await parseDsn(fixture('hard-bounce.eml'));
    const b = await parseDsn(fixture('hard-bounce.eml'));
    const c = await parseDsn(fixture('soft-bounce-failed.eml'));
    expect(a?.sourceKey).toBe(b?.sourceKey);
    expect(a?.sourceKey).not.toBe(c?.sourceKey);
  });
});

describe('classification', () => {
  it.each([
    ['failed', '5.1.1', true, true],
    ['failed', '5.1.10', true, true],
    ['failed', '5.1.7', true, false], // the sender's address: Avisa's fault
    ['failed', '5.7.1', true, false],
    ['failed', '4.2.2', false, false],
    ['delayed', '5.1.1', false, false],
  ] as const)('%s %s: hard %s, invalid address %s', (action, status, hard, invalid) => {
    expect(isHardBounce({ action, status })).toBe(hard);
    expect(isInvalidAddress({ action, status })).toBe(invalid);
  });
});

describe('fieldBlocks', () => {
  it('splits blocks at blank lines and unfolds continuation lines', () => {
    expect(fieldBlocks('A: 1\r\n  more\r\nB: 2\r\n\r\nC: 3\n')).toEqual([
      new Map([
        ['a', '1 more'],
        ['b', '2'],
      ]),
      new Map([['c', '3']]),
    ]);
  });
});
