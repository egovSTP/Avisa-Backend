import { ValidationError } from '../../http/errors.js';
import type { TemplateVersionRecord } from './repository.js';
import { placeholderTemplateService, templateChannels } from './service.js';

const receipt: TemplateVersionRecord = {
  id: 'v1',
  templateId: 't1',
  key: 'recibo',
  active: true,
  version: 1,
  variables: [],
  smsText: 'Recebemos {{ valor }}. Ref {{ref}}',
  emailSubject: 'Recibo {{ref}}',
  emailText: 'Valor: {{valor}}',
  emailHtml: '<p>Valor: {{valor}}</p>',
  inappTitle: null,
  inappBody: null,
};

describe('placeholderTemplateService', () => {
  const service = placeholderTemplateService();

  it('fills only the requested channels', async () => {
    await expect(
      service.render(receipt, { valor: '1 500,00 STN', ref: 42 }, ['sms']),
    ).resolves.toEqual({ sms: { text: 'Recebemos 1 500,00 STN. Ref 42' } });
  });

  it('escapes variables in e-mail HTML, not in the text parts', async () => {
    const content = await service.render(receipt, { valor: '<script>x</script>', ref: 'A&B' }, [
      'email',
    ]);

    expect(content.email).toEqual({
      subject: 'Recibo A&B',
      text: 'Valor: <script>x</script>',
      html: '<p>Valor: &lt;script&gt;x&lt;/script&gt;</p>',
    });
  });

  it('refuses missing variables, one field error each', async () => {
    const rendering = service.render(receipt, {}, ['sms', 'email']);

    await expect(rendering).rejects.toBeInstanceOf(ValidationError);
    await expect(rendering).rejects.toMatchObject({
      errors: [
        { pointer: '/variables/ref', location: 'body' },
        { pointer: '/variables/valor', location: 'body' },
      ],
    });
  });
});

describe('templateChannels', () => {
  it('lists the channels with content', () => {
    expect([...templateChannels(receipt)]).toEqual(['sms', 'email']);
    expect([...templateChannels({ ...receipt, smsText: null, inappBody: 'x' })]).toEqual([
      'email',
      'inapp',
    ]);
  });
});
