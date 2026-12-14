import type { DeliveryToSend } from '../handler.js';
import { buildEmail, htmlToText, messageIdFor, textToHtml } from './message.js';

const OPTIONS = { defaultFrom: 'noreply@avisa.gov.st', messageIdDomain: 'avisa.gov.st' };

function delivery(overrides: Partial<DeliveryToSend> = {}): DeliveryToSend {
  return {
    deliveryId: '0193a7c0-0000-7000-8000-000000000001',
    notificationId: '0193a7c0-0000-7000-8000-0000000000aa',
    channel: 'email',
    systemId: 's',
    systemDisplayName: 'GovPay',
    systemEmailReplyTo: null,
    attempts: 0,
    providerReference: null,
    providerSerial: '1',
    ambiguousAttempts: 0,
    recipient: { phone: null, email: 'joana@example.org', userId: null },
    smsSenderId: null,
    smsSenderName: null,
    emailSenderId: null,
    emailSender: null,
    content: {
      smsText: null,
      emailSubject: 'Pagamento recebido',
      emailText: null,
      emailHtml:
        '<p>Recebemos <b>1 500,00 STN</b>.</p><p><a href="https://govpay.gov.st/r/1">Ver recibo</a></p>',
      inappTitle: null,
      inappBody: null,
      inappLink: null,
    },
    ...overrides,
  };
}

describe('buildEmail', () => {
  it('sends as the system, from the global default sender when it has none', () => {
    const email = buildEmail(delivery(), OPTIONS);
    expect(email).toMatchObject({
      credentialRef: 'SMTP',
      from: { name: 'GovPay', address: 'noreply@avisa.gov.st' },
      to: 'joana@example.org',
      subject: 'Pagamento recebido',
      messageId: '<0193a7c0-0000-7000-8000-000000000001@avisa.gov.st>',
      headers: {
        'Auto-Submitted': 'auto-generated',
        'X-Avisa-Notification': '0193a7c0-0000-7000-8000-0000000000aa',
      },
    });
    expect(email?.replyTo).toBeUndefined();
  });

  it("uses the delivery's sender, its login, and the system's Reply-To", () => {
    const email = buildEmail(
      delivery({
        emailSender: { address: 'govpay@avisa.gov.st', credentialRef: 'SMTP_GOVPAY' },
        systemEmailReplyTo: 'apoio@govpay.gov.st',
      }),
      OPTIONS,
    );
    expect(email).toMatchObject({
      credentialRef: 'SMTP_GOVPAY',
      from: { address: 'govpay@avisa.gov.st' },
      replyTo: 'apoio@govpay.gov.st',
    });
  });

  it('makes the text part from the HTML', () => {
    const email = buildEmail(delivery(), OPTIONS);
    expect(email?.text).toBe('Recebemos 1 500,00 STN.\n\nVer recibo [https://govpay.gov.st/r/1]');
  });

  it('makes the HTML part from the text, escaped', () => {
    const email = buildEmail(
      delivery({
        content: {
          ...delivery().content,
          emailHtml: null,
          emailText: 'Olá <Joana>,\nRecebemos o pagamento.\n\nObrigado & até breve.',
        },
      }),
      OPTIONS,
    );
    expect(email?.text).toBe('Olá <Joana>,\nRecebemos o pagamento.\n\nObrigado & até breve.');
    expect(email?.html).toContain('<p>Olá &lt;Joana&gt;,<br>\nRecebemos o pagamento.</p>');
    expect(email?.html).toContain('<p>Obrigado &amp; até breve.</p>');
  });

  it('keeps both parts when both are given', () => {
    const email = buildEmail(
      delivery({ content: { ...delivery().content, emailText: 'Texto próprio.' } }),
      OPTIONS,
    );
    expect(email?.text).toBe('Texto próprio.');
    expect(email?.html).toContain('<b>1 500,00 STN</b>');
  });

  it('puts a display name and subject on one line', () => {
    const email = buildEmail(
      delivery({
        systemDisplayName: 'Gov\r\nPay',
        content: { ...delivery().content, emailSubject: 'Recibo\nBcc: x@example.org' },
      }),
      OPTIONS,
    );
    expect(email?.from.name).toBe('Gov Pay');
    expect(email?.subject).toBe('Recibo Bcc: x@example.org');
  });

  it('has nothing to send without a recipient or a subject', () => {
    expect(
      buildEmail(delivery({ recipient: { phone: null, email: null, userId: null } }), OPTIONS),
    ).toBeNull();
    expect(
      buildEmail(delivery({ content: { ...delivery().content, emailSubject: null } }), OPTIONS),
    ).toBeNull();
  });
});

describe('helpers', () => {
  it('builds the Message-ID on our domain', () => {
    expect(messageIdFor('abc', 'avisa.gov.st')).toBe('<abc@avisa.gov.st>');
  });

  it('turns text into a small HTML document and HTML back into text', () => {
    const html = textToHtml('Um\n\nDois', 'Título');
    expect(html).toContain('<title>Título</title>');
    expect(htmlToText(html)).toBe('Um\n\nDois');
  });
});
