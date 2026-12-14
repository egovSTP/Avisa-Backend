import { ValidationError } from '../../http/errors.js';
import type { TemplateVersionRecord } from './repository.js';
import {
  TemplateDefinitionError,
  templateChannels,
  templateService,
  validateTemplateVersion,
  type TemplateDefinition,
} from './service.js';

function version(fields: Partial<TemplateVersionRecord> = {}): TemplateVersionRecord {
  return {
    id: `v-${String(Math.random())}`,
    templateId: 't1',
    key: 'recibo',
    active: true,
    highPriority: false,
    version: 1,
    variables: [
      { name: 'nome', type: 'string' },
      { name: 'valor', type: 'money' },
      { name: 'data', type: 'date' },
      { name: 'ref', type: 'string' },
      { name: 'nota', type: 'string', required: false },
    ],
    smsText: 'Recebemos {{valor}} em {{data}}. Ref {{ref}}',
    emailSubject: 'Recibo {{ref}}',
    emailText: 'Caro(a) {{nome}},\nrecebemos {{valor}}.\n{{nota}}',
    emailHtml: '<p>Caro(a) {{nome}},</p><p>recebemos <b>{{valor}}</b>.</p><p>{{nota}}</p>',
    inappTitle: 'Pagamento {{ref}}',
    inappBody: 'Recebemos {{valor}}.',
    inappLink: 'https://govpay.st/recibos/{{ref}}?origem=avisa',
    ...fields,
  };
}

/** A version with SMS content only. */
function smsOnly(variables: unknown[], smsText: string): TemplateVersionRecord {
  return version({
    variables,
    smsText,
    emailSubject: null,
    emailText: null,
    emailHtml: null,
    inappTitle: null,
    inappBody: null,
    inappLink: null,
  });
}

const values = {
  nome: 'Joana',
  valor: 1500,
  data: '2026-12-14',
  ref: 'GP-2026/42',
};

const service = templateService();

describe('templateService', () => {
  it('renders each requested channel, with São Tomé formats', async () => {
    const content = await service.render(version(), values, ['sms', 'email', 'inapp']);

    expect(content).toEqual({
      sms: { text: 'Recebemos 1 500,00 STN em 14/12/2026. Ref GP-2026/42', parts: 1 },
      email: {
        subject: 'Recibo GP-2026/42',
        text: 'Caro(a) Joana,\nrecebemos 1 500,00 STN.\n',
        html: '<p>Caro(a) Joana,</p><p>recebemos <b>1 500,00 STN</b>.</p><p></p>',
      },
      inapp: {
        title: 'Pagamento GP-2026/42',
        body: 'Recebemos 1 500,00 STN.',
        link: 'https://govpay.st/recibos/GP-2026%2F42?origem=avisa',
      },
    });
  });

  it('renders only the requested channels', async () => {
    await expect(service.render(version(), values, ['sms'])).resolves.toEqual({
      sms: { text: 'Recebemos 1 500,00 STN em 14/12/2026. Ref GP-2026/42', parts: 1 },
    });
  });

  it('transliterates the SMS to GSM-7 and counts its parts', async () => {
    const template = smsOnly(
      [{ name: 'nome' }],
      'Olá {{nome}}, a sua declaração está concluída. Obrigado — «Impostos».',
    );

    const { sms } = await service.render(template, { nome: 'Conceição Ângela' }, ['sms']);

    expect(sms).toEqual({
      text: 'Ola Conceicao Angela, a sua declaracao esta concluida. Obrigado - "Impostos".',
      parts: 1,
    });
    const long = await service.render(template, { nome: 'x'.repeat(200) }, ['sms']);
    expect(long.sms?.parts).toBe(2);
  });

  it('escapes an HTML injection attempt in the e-mail HTML only', async () => {
    const attack = '<script>alert(1)</script><img src=x onerror="steal()">&\'';

    const { email } = await service.render(version(), { ...values, nome: attack }, ['email']);

    expect(email?.html).toBe(
      '<p>Caro(a) &lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=&quot;steal()&quot;&gt;&amp;&#39;,</p>' +
        '<p>recebemos <b>1 500,00 STN</b>.</p><p></p>',
    );
    expect(email?.text).toContain(`Caro(a) ${attack},`);
  });

  it('strips control characters, and keeps headers and titles on one line', async () => {
    const ref = 'GP-1\r\nBcc: alguem@example.org\u0007\u202e';

    const content = await service.render(
      version(),
      { ...values, ref, nome: 'Joana\r\nSilva\u0000' },
      ['sms', 'email', 'inapp'],
    );

    expect(content.email?.subject).toBe('Recibo GP-1 Bcc: alguem@example.org');
    expect(content.email?.text).toContain('Caro(a) Joana\nSilva,');
    expect(content.inapp?.title).toBe('Pagamento GP-1 Bcc: alguem@example.org');
    expect(content.sms?.text).toBe(
      'Recebemos 1 500,00 STN em 14/12/2026. Ref GP-1 Bcc: alguem@example.org',
    );
  });

  it('never reads a value as template syntax', async () => {
    const { sms } = await service.render(version(), { ...values, ref: '{{valor}} {{#x}}' }, [
      'sms',
    ]);
    expect(sms?.text).toBe('Recebemos 1 500,00 STN em 14/12/2026. Ref ((valor)) ((#x))');
  });

  it('keeps a variable from leaving the link’s site', async () => {
    const { inapp } = await service.render(version(), { ...values, ref: '../../evil?x=1#frag' }, [
      'inapp',
    ]);
    expect(inapp?.link).toBe(
      'https://govpay.st/recibos/..%2F..%2Fevil%3Fx%3D1%23frag?origem=avisa',
    );
  });

  it('refuses missing variables, one error each, only for the requested channels', async () => {
    const rendering = service.render(version(), { valor: 10 }, ['sms', 'email']);

    await expect(rendering).rejects.toBeInstanceOf(ValidationError);
    await expect(rendering).rejects.toMatchObject({
      errors: [
        { location: 'body', pointer: '/variables/data', detail: 'Variável obrigatória em falta.' },
        { location: 'body', pointer: '/variables/nome' },
        { location: 'body', pointer: '/variables/ref' },
      ],
    });
    // inapp uses only valor and ref: nome and data are not needed for it.
    await expect(
      service.render(version(), { valor: 10, ref: 'A' }, ['inapp']),
    ).resolves.toHaveProperty('inapp.body', 'Recebemos 10,00 STN.');
  });

  it('refuses values of the wrong type and variables the template does not declare', async () => {
    const rendering = service.render(
      version(),
      { nome: '  ', valor: '1.234', data: '2026-02-30', ref: 7, outra: 'x', 'a/b': 1 },
      ['sms', 'email'],
    );

    await expect(rendering).rejects.toMatchObject({
      errors: [
        { pointer: '/variables/a~1b', detail: 'Este modelo não declara esta variável.' },
        { pointer: '/variables/data', detail: expect.stringContaining('AAAA-MM-DD') as string },
        { pointer: '/variables/nome', detail: 'Não pode estar vazia.' },
        { pointer: '/variables/outra' },
        { pointer: '/variables/ref', detail: 'Tem de ser texto.' },
        { pointer: '/variables/valor', detail: expect.stringContaining('dobras') as string },
      ],
    });
  });

  it.each([
    ['number', 1500.5, '1 500,5'],
    ['money', '99.9', '99,90 STN'],
    ['date', '2026-12-14T23:59:00-01:00', '15/12/2026'],
    ['string', 'texto', 'texto'],
  ])('formats a %s', async (type, value, text) => {
    const template = smsOnly([{ name: 'v', type }], '{{v}}');
    await expect(service.render(template, { v: value }, ['sms'])).resolves.toEqual({
      sms: { text, parts: 1 },
    });
  });

  it('treats a broken stored version as Avisa’s error, not the caller’s', async () => {
    const broken = version({ smsText: 'Olá {{#nome}}' });
    await expect(service.render(broken, values, ['sms'])).rejects.toBeInstanceOf(
      TemplateDefinitionError,
    );
  });
});

describe('validateTemplateVersion', () => {
  const valid: TemplateDefinition = version();

  it('accepts a valid definition', () => {
    expect(validateTemplateVersion(valid)).toEqual([]);
  });

  it('lists every problem with the field it is in', () => {
    const problems = validateTemplateVersion({
      ...valid,
      smsText: 'Olá {{cliente}}',
      emailSubject: 'Recibo\n{{ref}}',
      emailHtml: '{{{valor}}}',
      inappLink: 'https://{{dominio}}/x',
    });

    expect(problems.map((p) => p.field)).toEqual([
      'smsText', // cliente is not declared
      'emailHtml', // {{{ }}}
      'inappLink', // dominio is not declared
      'emailSubject', // a line break
      'inappLink', // a variable in the host
    ]);
  });

  it('refuses bad declarations: unknown type, bad name, repeated name', () => {
    const fields = (variables: unknown) =>
      validateTemplateVersion({ ...valid, variables }).map((p) => p.field);

    expect(fields([{ name: 'valor', type: 'currency' }])).toEqual(['variables']);
    expect(fields([{ name: 'o valor' }])).toEqual(['variables']);
    expect(fields([{ name: 'nome' }, { name: 'nome' }])[0]).toBe('variables');
    expect(fields({ nome: 'string' })).toEqual(['variables']);
  });

  it('refuses a link that is not https or a version with no channel', () => {
    expect(validateTemplateVersion({ ...valid, inappLink: 'http://govpay.st/x' })).toHaveLength(1);
    expect(
      validateTemplateVersion({
        ...valid,
        smsText: null,
        emailSubject: null,
        emailText: null,
        emailHtml: null,
        inappTitle: null,
        inappBody: null,
        inappLink: null,
      }),
    ).toEqual([{ field: 'smsText', detail: 'O modelo precisa de conteúdo para um canal.' }]);
  });
});

describe('templateChannels', () => {
  it('lists the channels with content', () => {
    expect([...templateChannels(version({ inappBody: null }))]).toEqual(['sms', 'email']);
    expect([...templateChannels(version({ smsText: null }))]).toEqual(['email', 'inapp']);
  });
});
