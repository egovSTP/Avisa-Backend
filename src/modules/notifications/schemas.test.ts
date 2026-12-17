import { parseWithPtMessages, toFieldErrors } from '../../http/problem.js';
import { requestHash } from './request-hash.js';
import {
  createNotificationBodySchema,
  dashboardSendBodySchema,
  idempotencyKeySchema,
} from './schemas.js';

function parse(body: unknown) {
  return parseWithPtMessages(createNotificationBodySchema, body);
}

/** The pointers of the failing fields, or [] when the body is valid. */
function pointers(body: unknown): string[] {
  const result = parse(body);
  return result.success ? [] : toFieldErrors(result.error).map((error) => error.pointer);
}

const smsText = {
  channels: ['sms'],
  recipient: { phone: '991 2345' },
  text: { sms: 'Pagamento recebido.' },
};

describe('the notification request', () => {
  it('accepts raw text and normalises the recipient', () => {
    const result = parse({
      ...smsText,
      channels: ['sms', 'email'],
      recipient: { phone: '991 2345', email: 'Joana.Silva@Example.ORG' },
      text: { sms: 'Olá', emailSubject: 'Recibo', emailText: 'Olá' },
      reference: '  GP-1  ',
    });

    expect(result.success && result.data).toMatchObject({
      recipient: { phone: '+2399912345', email: 'joana.silva@example.org' },
      reference: 'GP-1',
    });
  });

  it('accepts a template with variables', () => {
    expect(
      pointers({
        channels: ['email'],
        recipient: { email: 'a@example.org' },
        template: { key: 'recibo', version: 2 },
        variables: { valor: '1 500,00 STN', pago: true, total: 3 },
      }),
    ).toEqual([]);
  });

  it('accepts link and list variables, and refuses other shapes', () => {
    const withVariables = (variables: unknown) => ({
      channels: ['email'],
      recipient: { email: 'a@example.org' },
      template: { key: 'comprovativo' },
      variables,
    });
    expect(
      pointers(
        withVariables({
          acao: { text: 'Pagar', url: 'https://govpay.gov.st/p' },
          detalhes: [{ label: 'Referência', value: 'GP-42' }],
        }),
      ),
    ).toEqual([]);
    expect(pointers(withVariables({ acao: { text: 'Pagar', href: 'x' } }))).not.toEqual([]);
    expect(pointers(withVariables({ detalhes: [{ label: 'A', value: 'B', x: 1 }] }))).not.toEqual(
      [],
    );
    expect(pointers(withVariables({ outro: { a: 1 } }))).not.toEqual([]);
  });

  it('needs the recipient field of each requested channel', () => {
    expect(
      pointers({
        channels: ['sms', 'email', 'inapp'],
        recipient: { phone: '9912345' },
        text: { sms: 'a', emailSubject: 'b', emailText: 'c', inapp: 'd' },
      }),
    ).toEqual(['/recipient/email', '/recipient/userId']);
  });

  it('needs the text of each requested channel', () => {
    expect(
      pointers({
        channels: ['sms', 'email'],
        recipient: { phone: '9912345', email: 'a@example.org' },
        text: { inapp: 'x' },
      }),
    ).toEqual(['/text/sms', '/text/emailSubject', '/text/emailText']);
  });

  it('wants a template or text, not both and not neither', () => {
    expect(pointers({ channels: smsText.channels, recipient: smsText.recipient })).toEqual([
      '/template',
    ]);
    expect(pointers({ ...smsText, template: { key: 'x' } })).toEqual(['/template']);
    expect(pointers({ ...smsText, variables: { a: 1 } })).toEqual(['/variables']);
  });

  it('refuses invalid phones, groups, repeated channels and unknown fields', () => {
    expect(pointers({ ...smsText, recipient: { phone: '2221234' } })).toEqual(['/recipient/phone']);
    expect(pointers({ ...smsText, recipient: { phone: '9912345', group: 'g' } })).toEqual([
      '/recipient/group',
    ]);
    expect(pointers({ ...smsText, channels: ['sms', 'sms'] })).toEqual(['/channels/1']);
    expect(pointers({ ...smsText, channels: [] })).toEqual(['/channels']);
    expect(pointers({ ...smsText, channels: ['push'] })).toEqual(['/channels/0']);
    expect(pointers({ ...smsText, systemId: 'outro' })).toEqual(['/systemId']);
  });

  describe('a group recipient (T6.2)', () => {
    const toGroup = {
      channels: ['inapp'],
      recipient: { group: { role: 'gestor' } },
      text: { inapp: 'Pagamento recebido.' },
    };

    it('accepts a role, with or without an institution', () => {
      expect(pointers(toGroup)).toEqual([]);
      const result = parse({
        ...toGroup,
        recipient: { group: { role: 'gestor', institutionId: '  dgrn ' } },
      });
      expect(result.success && result.data.recipient.group).toEqual({
        role: 'gestor',
        institutionId: 'dgrn',
      });
    });

    it('takes the inapp channel only: no SMS or e-mail to groups', () => {
      expect(
        pointers({
          ...toGroup,
          channels: ['inapp', 'sms'],
          text: { inapp: 'a', sms: 'a' },
        }),
      ).toEqual(['/channels/1', '/recipient/phone']);
      expect(
        pointers({
          ...toGroup,
          channels: ['email'],
          text: { emailSubject: 'a', emailText: 'a' },
        }),
      ).toEqual(['/channels/0', '/recipient/email']);
    });

    it('stands alone: no user id, phone or e-mail with it', () => {
      expect(
        pointers({ ...toGroup, recipient: { group: { role: 'gestor' }, userId: 'u-1' } }),
      ).toEqual(['/recipient/userId']);
    });

    it('refuses a malformed group', () => {
      expect(pointers({ ...toGroup, recipient: { group: { role: '' } } })).toEqual([
        '/recipient/group/role',
      ]);
      expect(pointers({ ...toGroup, recipient: { group: { role: 'a\nb' } } })).toEqual([
        '/recipient/group/role',
      ]);
      expect(
        pointers({ ...toGroup, recipient: { group: { role: 'gestor', members: ['u-1'] } } }),
      ).toEqual(['/recipient/group/members']);
    });
  });

  it('refuses an e-mail subject with a line break (header injection)', () => {
    expect(
      pointers({
        channels: ['email'],
        recipient: { email: 'a@example.org' },
        text: { emailSubject: 'Recibo\r\nBcc: x@example.org', emailText: 'a' },
      }),
    ).toEqual(['/text/emailSubject']);
  });

  it('takes an optional single-line in-app title with the in-app text', () => {
    const inapp = { channels: ['inapp'], recipient: { userId: 'u-1' } };
    expect(pointers({ ...inapp, text: { inapp: 'Olá', inappTitle: 'Aviso' } })).toEqual([]);
    expect(pointers({ ...inapp, text: { inapp: 'Olá', inappTitle: 'A\nB' } })).toEqual([
      '/text/inappTitle',
    ]);
    expect(pointers({ ...inapp, text: { inapp: 'Olá', inappTitle: 'x'.repeat(201) } })).toEqual([
      '/text/inappTitle',
    ]);
  });

  it('refuses a callback URL that is not http(s)', () => {
    expect(pointers({ ...smsText, callbackUrl: 'ftp://example.org/x' })).toEqual(['/callbackUrl']);
    expect(pointers({ ...smsText, callbackUrl: 'https://govpay.gov.st/avisa' })).toEqual([]);
  });
});

describe('the Idempotency-Key header', () => {
  it.each(['abcd1234', 'govpay:recibo/2026-0042', 'x'.repeat(128)])('accepts %p', (key) => {
    expect(idempotencyKeySchema.safeParse(key).success).toBe(true);
  });

  it.each([undefined, 'short', 'x'.repeat(129), 'com espaço', 'acentuação-ç'])(
    'refuses %p',
    (key) => {
      expect(idempotencyKeySchema.safeParse(key).success).toBe(false);
    },
  );
});

describe('requestHash', () => {
  function hashOf(body: unknown): string {
    const result = parse(body);
    if (!result.success) throw new Error('invalid test body');
    return requestHash(result.data);
  }

  it('is the same for the same request written differently', () => {
    const a = hashOf({
      channels: ['sms', 'email'],
      recipient: { phone: '991 2345', email: 'A@Example.org' },
      text: { sms: 'Olá', emailSubject: 'Recibo', emailText: 'Olá' },
    });
    const b = hashOf({
      text: { emailText: 'Olá', emailSubject: 'Recibo', sms: 'Olá' },
      recipient: { email: 'a@example.org', phone: '+2399912345' },
      channels: ['email', 'sms'],
    });

    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toBe(a);
  });

  it('changes with the content, the recipient or the reference', () => {
    const base = hashOf(smsText);

    expect(hashOf({ ...smsText, text: { sms: 'Pagamento recebido!' } })).not.toBe(base);
    expect(hashOf({ ...smsText, recipient: { phone: '9912346' } })).not.toBe(base);
    expect(hashOf({ ...smsText, reference: 'GP-1' })).not.toBe(base);
  });
});

describe('a confidential dashboard send (T9.2)', () => {
  const base = {
    systemId: '0190c7b4-0000-7000-8000-000000000001',
    idempotencyKey: 'chave-confidencial-1',
    confidential: true,
    channels: ['inapp', 'email', 'sms'],
    recipient: { userId: 'user-ana', phone: '9912345' },
    text: { inapp: 'A decisão sobre o seu processo' },
  };
  const problems = (body: unknown): { path: string; message: string }[] => {
    const result = dashboardSendBodySchema.safeParse(body);
    return result.success
      ? []
      : result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  };

  it('accepts a person, the inbox text, and the notice channels without their text', () => {
    expect(problems(base)).toEqual([]);
    expect(problems({ ...base, channels: ['inapp'], recipient: { userId: 'user-ana' } })).toEqual(
      [],
    );
    expect(
      problems({
        ...base,
        text: undefined,
        template: { key: 'decisao' },
        variables: { processo: 'P-1' },
      }),
    ).toEqual([]);
  });

  it('needs an Autentica person, never a group', () => {
    expect(problems({ ...base, recipient: { phone: '9912345' } }).map((p) => p.path)).toContain(
      'recipient.userId',
    );
    expect(
      problems({
        ...base,
        channels: ['inapp'],
        recipient: { group: { role: 'gestor' } },
      }).map((p) => p.path),
    ).toEqual(expect.arrayContaining(['recipient.group', 'recipient.userId']));
  });

  it('needs the inbox channel', () => {
    expect(problems({ ...base, channels: ['email'] }).map((p) => p.path)).toContain('channels');
  });

  it('refuses a typed e-mail address: the notice goes to the one Autentica holds', () => {
    expect(
      problems({ ...base, recipient: { ...base.recipient, email: 'ana@example.org' } }).map(
        (p) => p.path,
      ),
    ).toEqual(['recipient.email']);
  });

  it('refuses SMS and e-mail text: they carry a fixed notice', () => {
    expect(
      problems({
        ...base,
        text: { inapp: 'x', sms: 'segredo', emailSubject: 'segredo', emailText: 'segredo' },
      }).map((p) => p.path),
    ).toEqual(['text.sms', 'text.emailSubject', 'text.emailText']);
  });

  it('still needs the phone for sms, and the inbox text', () => {
    expect(
      problems({ ...base, recipient: { userId: 'user-ana' }, text: { inapp: undefined } }).map(
        (p) => p.path,
      ),
    ).toEqual(['recipient.phone', 'text.inapp']);
  });
});
