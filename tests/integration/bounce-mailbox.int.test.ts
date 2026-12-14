/**
 * The bounces mailbox over IMAP (imapflow) against a real IMAP server: GreenMail, started
 * with Testcontainers, over IMAPS with its self-signed certificate (as SiteGround's is on
 * port 993, but trusted there).
 *
 * - every message handled is moved to the processed or the ignored folder, by the
 *   handler's answer; the folders are created when missing; nothing is deleted;
 * - a run takes at most batchSize messages; the rest wait for the next;
 * - a message whose handling fails stays in the mailbox, and the run stops there.
 */
import { ImapFlow } from 'imapflow';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import {
  imapBounceMailbox,
  type MailboxSettings,
} from '../../src/channels/email/bounce-mailbox.js';

const GREENMAIL_IMAGE = 'greenmail/standalone:2.1.5';
const USER = 'bounces@avisa.gov.st';
const PASSWORD = 'pw-bounces';

let greenmail: StartedTestContainer;
let settings: MailboxSettings;

function message(subject: string, report: boolean): string {
  const lines = report
    ? [
        'Content-Type: multipart/report; report-type=delivery-status; boundary=B',
        '',
        '--B',
        'Content-Type: message/delivery-status',
        '',
        'Reporting-MTA: dns; mx.example.org',
        '',
        'Final-Recipient: rfc822; a@example.org',
        'Action: failed',
        'Status: 5.1.1',
        '--B--',
      ]
    : ['Content-Type: text/plain', '', 'Fora do escritório.'];
  return [
    'From: Mailer <mailer-daemon@example.org>',
    `To: ${USER}`,
    `Subject: ${subject}`,
    `Message-ID: <${subject}@example.org>`,
    'MIME-Version: 1.0',
    ...lines,
    '',
  ].join('\r\n');
}

/** A plain IMAP client for setting up and checking the mailbox. */
async function withClient<T>(work: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow({
    host: greenmail.getHost(),
    port: greenmail.getMappedPort(3143),
    secure: false,
    auth: { user: USER, pass: PASSWORD },
    logger: false,
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.logout();
  }
}

async function append(...messages: string[]): Promise<void> {
  await withClient(async (client) => {
    for (const raw of messages) await client.append('INBOX', raw);
  });
}

async function subjects(folder: string): Promise<string[]> {
  return withClient(async (client) => {
    const exists = (await client.list()).some((f) => f.path === folder);
    if (!exists) return [];
    const lock = await client.getMailboxLock(folder);
    try {
      const found: string[] = [];
      for await (const m of client.fetch('1:*', { envelope: true })) {
        found.push(m.envelope?.subject ?? '');
      }
      return found.sort();
    } catch {
      return []; // an empty folder: 1:* matches nothing
    } finally {
      lock.release();
    }
  });
}

beforeAll(async () => {
  greenmail = await new GenericContainer(GREENMAIL_IMAGE)
    .withEnvironment({
      GREENMAIL_OPTS:
        '-Dgreenmail.setup.test.imap -Dgreenmail.setup.test.imaps -Dgreenmail.hostname=0.0.0.0 ' +
        `-Dgreenmail.users=bounces:${PASSWORD}@avisa.gov.st ` +
        '-Dgreenmail.users.login=email',
    })
    .withExposedPorts(3143, 3993)
    .withWaitStrategy(Wait.forListeningPorts())
    .start();
  settings = {
    host: greenmail.getHost(),
    port: greenmail.getMappedPort(3993),
    user: USER,
    password: PASSWORD,
    mailbox: 'INBOX',
    processedFolder: 'Processados',
    ignoredFolder: 'Ignorados',
    batchSize: 2,
    tlsAllowUntrusted: true,
    connectTimeoutMs: 10_000,
  };
}, 180_000);

afterAll(async () => {
  await greenmail.stop();
});

const isReport = (source: Buffer): boolean => source.toString('utf8').includes('delivery-status');

describe('imapBounceMailbox', () => {
  it('moves each message by the answer, a batch at a time, and deletes nothing', async () => {
    await append(message('dsn-1', true), message('ferias', false), message('dsn-2', true));
    const mailbox = imapBounceMailbox(settings);
    const seen: Date[] = [];
    const handle = ({ source, arrivedAt }: { source: Buffer; arrivedAt: Date }) => {
      seen.push(arrivedAt);
      return Promise.resolve(isReport(source) ? ('processed' as const) : ('ignored' as const));
    };

    await expect(mailbox.drain(handle)).resolves.toEqual({
      processed: 1,
      ignored: 1,
      failed: 0,
      remaining: 1,
    });
    await expect(mailbox.drain(handle)).resolves.toEqual({
      processed: 1,
      ignored: 0,
      failed: 0,
      remaining: 0,
    });

    expect(await subjects('INBOX')).toEqual([]);
    expect(await subjects('Processados')).toEqual(['dsn-1', 'dsn-2']);
    expect(await subjects('Ignorados')).toEqual(['ferias']);
    expect(seen.every((date) => date instanceof Date && !Number.isNaN(date.getTime()))).toBe(true);
  });

  it('leaves a message whose handling failed, and stops the run there', async () => {
    await append(message('dsn-3', true), message('dsn-4', true));
    const mailbox = imapBounceMailbox(settings);

    const result = await mailbox.drain(() => Promise.reject(new Error('database is down')));

    expect(result).toMatchObject({ processed: 0, ignored: 0, failed: 1, remaining: 2 });
    expect(result.error).toEqual(new Error('database is down'));
    expect(await subjects('INBOX')).toEqual(['dsn-3', 'dsn-4']);

    // Next run, the database is back.
    await expect(mailbox.drain(() => Promise.resolve('processed'))).resolves.toMatchObject({
      processed: 2,
    });
    expect(await subjects('Processados')).toEqual(['dsn-1', 'dsn-2', 'dsn-3', 'dsn-4']);
  });

  it('refuses a wrong password', async () => {
    const mailbox = imapBounceMailbox({ ...settings, password: 'wrong' });
    await expect(mailbox.drain(() => Promise.resolve('processed'))).rejects.toThrow();
  });
});
