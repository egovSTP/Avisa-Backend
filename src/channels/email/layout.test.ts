import { bodyFragment, FOOTER_NO_REPLY, FOOTER_SENT_BY, renderEmailLayout } from './layout.js';

const INPUT = {
  systemName: 'GovPay',
  logoUrl: null,
  subject: 'Recibo',
  bodyHtml: '<p>Olá</p>',
  bodyText: 'Olá',
  hasReplyTo: false,
};

describe('renderEmailLayout', () => {
  it('frames the content with the system name and the footer, accents included', () => {
    const { html, text } = renderEmailLayout(INPUT);
    expect(html).toContain('<p>Olá</p>');
    expect(html).toContain('>GovPay</td>');
    expect(FOOTER_SENT_BY).toBe(
      'Enviado pelo Avisa, o serviço de notificações do Governo de São Tomé e Príncipe.',
    );
    expect(html).toContain(FOOTER_SENT_BY);
    expect(html).toContain(FOOTER_NO_REPLY);
    expect(text).toBe(`GovPay\n\nOlá\n\n-- \n${FOOTER_SENT_BY}\n${FOOTER_NO_REPLY}\n`);
  });

  it('is at most 600 px wide, table-based, with Avisa colours inline', () => {
    const { html } = renderEmailLayout(INPUT);
    expect(html).toContain('max-width:600px');
    expect(html).toContain('<!--[if mso]><table role="presentation" width="600"');
    expect(html).toContain('border-bottom:4px solid #0B2559');
    expect(html).toContain('color:#0F172A');
    expect(html).not.toMatch(/<div\b/);
  });

  it('works without images: no logo, the name is text; with a logo, the name stays', () => {
    expect(renderEmailLayout(INPUT).html).not.toContain('<img');
    const withLogo = renderEmailLayout({ ...INPUT, logoUrl: 'https://govpay.gov.st/logo.png' });
    expect(withLogo.html).toContain('<img src="https://govpay.gov.st/logo.png" alt=""');
    expect(withLogo.html).toContain('>GovPay</td>');
  });

  it('escapes the system name, the subject and the logo address', () => {
    const { html } = renderEmailLayout({
      ...INPUT,
      systemName: 'A & <B>',
      subject: '<script>',
      logoUrl: 'https://x.st/l.png?a=1&b="2"',
    });
    expect(html).toContain('>A &amp; &lt;B&gt;</td>');
    expect(html).toContain('<title>&lt;script&gt;</title>');
    expect(html).toContain('src="https://x.st/l.png?a=1&amp;b=&quot;2&quot;"');
  });

  it('says replies are read when the system has a Reply-To', () => {
    const { html, text } = renderEmailLayout({ ...INPUT, hasReplyTo: true });
    expect(html).not.toContain(FOOTER_NO_REPLY);
    expect(text).toContain('Pode responder a este email: a resposta chega a GovPay.');
  });
});

describe('bodyFragment', () => {
  it('keeps a fragment as it is', () => {
    expect(bodyFragment('<p>Olá</p>')).toBe('<p>Olá</p>');
  });

  it("takes a whole document's body", () => {
    expect(
      bodyFragment(
        '<!DOCTYPE html><html><head><title>x</title><style>p{}</style></head>' +
          '<body class="a"><p>Olá</p></body></html>',
      ),
    ).toBe('<p>Olá</p>');
  });

  it('drops a head and html tags without a body', () => {
    expect(bodyFragment('<html><head><title>x</title></head><p>Olá</p></html>')).toBe('<p>Olá</p>');
  });
});
