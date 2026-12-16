import type { DeliveryToSend } from '../handler.js';
import { FOOTER_NO_REPLY, FOOTER_SENT_BY } from './layout.js';
import { buildEmail, htmlToText, messageIdFor, textToHtml } from './message.js';

const OPTIONS = {
  defaultFrom: 'noreply@avisa.gov.st',
  messageIdDomain: 'avisa.gov.st',
  returnPath: 'bounces@avisa.gov.st',
};

/** The text part as the layout frames it. */
function framed(system: string, body: string, reply = FOOTER_NO_REPLY): string {
  return `${system}\n\n${body}\n\n-- \n${FOOTER_SENT_BY}\n${reply}\n`;
}

function delivery(overrides: Partial<DeliveryToSend> = {}): DeliveryToSend {
  return {
    deliveryId: '0193a7c0-0000-7000-8000-000000000001',
    notificationId: '0193a7c0-0000-7000-8000-0000000000aa',
    channel: 'email',
    systemId: 's',
    systemDisplayName: 'GovPay',
    systemEmailReplyTo: null,
    systemEmailLogoUrl: null,
    attempts: 0,
    providerReference: null,
    providerSerial: '1',
    ambiguousAttempts: 0,
    highPriority: false,
    confidential: false,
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

  it('makes the text part from the HTML, in the layout', () => {
    const email = buildEmail(delivery(), OPTIONS);
    expect(email?.text).toBe(
      framed('GovPay', 'Recebemos 1 500,00 STN.\n\nVer recibo [https://govpay.gov.st/r/1]'),
    );
  });

  it('puts the HTML in the layout, with the system and the footer', () => {
    const email = buildEmail(delivery(), OPTIONS);
    expect(email?.html).toMatch(/^<!DOCTYPE html>/);
    expect(email?.html).toContain('<html lang="pt"');
    expect(email?.html).toContain('<title>Pagamento recebido</title>');
    expect(email?.html).toContain('>GovPay</td>');
    expect(email?.html).toContain('<p>Recebemos <b>1 500,00 STN</b>.</p>');
    expect(email?.html).toContain(
      'Enviado pelo Avisa, o serviço de notificações do Governo de São Tomé e Príncipe.',
    );
    expect(email?.html).toContain('Não responda a este email.');
  });

  it('sends bounces to the Return-Path, or to the sender when there is none', () => {
    expect(buildEmail(delivery(), OPTIONS)?.envelopeFrom).toBe('bounces@avisa.gov.st');
    expect(buildEmail(delivery(), { ...OPTIONS, returnPath: null })?.envelopeFrom).toBe(
      'noreply@avisa.gov.st',
    );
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
    expect(email?.text).toBe(
      framed('GovPay', 'Olá <Joana>,\nRecebemos o pagamento.\n\nObrigado & até breve.'),
    );
    expect(email?.html).toContain(
      '<p style="margin:0 0 16px">Olá &lt;Joana&gt;,<br>\nRecebemos o pagamento.</p>',
    );
    expect(email?.html).toContain('<p style="margin:0 0 16px">Obrigado &amp; até breve.</p>');
  });

  it('keeps both parts when both are given', () => {
    const email = buildEmail(
      delivery({ content: { ...delivery().content, emailText: 'Texto próprio.' } }),
      OPTIONS,
    );
    expect(email?.text).toBe(framed('GovPay', 'Texto próprio.'));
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

  it('turns text into HTML paragraphs and HTML back into text', () => {
    const html = textToHtml('Um\n\nDois');
    expect(html).toBe('<p style="margin:0 0 16px">Um</p>\n<p style="margin:0 0 16px">Dois</p>');
    expect(htmlToText(html)).toBe('Um\n\nDois');
  });
});
