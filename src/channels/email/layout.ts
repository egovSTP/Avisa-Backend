/**
 * The common layout of every e-mail Avisa sends (T3.3): the sending system's name (and
 * logo, if it has one) at the top, the content in the middle, and Avisa's footer.
 *
 * Built for e-mail clients, not browsers:
 * - tables for layout and inline CSS for everything that matters (Outlook on Windows
 *   ignores most CSS, Gmail drops <style> in some views); the <style> block in the head
 *   only adds what is nice to have (mobile padding, heading colour in own templates);
 * - at most 600 px wide, full width on a phone; a fixed 600 px "ghost" table for Outlook;
 * - readable with images off: the logo is an extra, the system's name is always text;
 * - light only (color-scheme: light), colours with a contrast of at least 7:1 on white.
 *
 * The content is the body of the template or request (an HTML fragment). A whole HTML
 * document given as raw text (POST /notifications with text.emailHtml) is reduced to
 * what is inside its <body>.
 *
 * The text part gets the same frame in plain text.
 */
import { EMAIL_COLOURS, EMAIL_FONT, escapeHtml } from './html.js';

export const FOOTER_SENT_BY =
  'Enviado pelo Avisa, o serviço de notificações do Governo de São Tomé e Príncipe.';
export const FOOTER_NO_REPLY = 'Não responda a este email.';

export interface LayoutInput {
  /** The sending system's display name: the header, and the logo's alt text. */
  systemName: string;
  /** https address of the system's logo, if it has one. */
  logoUrl: string | null;
  /** The e-mail's subject: the document's <title>. */
  subject: string;
  /** The content as an HTML fragment (or a whole document: its body is used). */
  bodyHtml: string;
  /** The content as plain text. */
  bodyText: string;
  /** The e-mail has a Reply-To (the system's): replies are read, so say so. */
  hasReplyTo: boolean;
}

export interface LaidOutEmail {
  html: string;
  text: string;
}

/** What is inside <body> when given a whole document; the fragment itself otherwise. */
export function bodyFragment(html: string): string {
  const body = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(html);
  if (body?.[1] !== undefined) return body[1].trim();
  return html
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, '')
    .replace(/<\/?(html|body)\b[^>]*>/gi, '')
    .trim();
}

function replyLine(input: LayoutInput): string {
  return input.hasReplyTo
    ? `Pode responder a este email: a resposta chega a ${input.systemName}.`
    : FOOTER_NO_REPLY;
}

function header(input: LayoutInput): string {
  const { navy } = EMAIL_COLOURS;
  const name = escapeHtml(input.systemName);
  const nameCell =
    `<td valign="middle" style="font-family:${EMAIL_FONT};font-size:20px;line-height:26px;` +
    `font-weight:bold;color:${navy}">${name}</td>`;
  const logoCell =
    input.logoUrl === null
      ? ''
      : `<td valign="middle" style="padding-right:12px"><img src="${escapeHtml(input.logoUrl)}" ` +
        `alt="" height="40" style="display:block;height:40px;max-height:40px;width:auto;` +
        `border:0;outline:none;text-decoration:none"></td>`;
  return (
    '<table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr>' +
    `${logoCell}${nameCell}</tr></table>`
  );
}

export function renderEmailLayout(input: LayoutInput): LaidOutEmail {
  const { navy, text, muted, rule, background, white } = EMAIL_COLOURS;
  const font = `font-family:${EMAIL_FONT}`;
  const html =
    '<!DOCTYPE html>\n' +
    '<html lang="pt" dir="ltr">\n<head>\n' +
    '<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<meta name="x-apple-disable-message-reformatting">\n' +
    '<meta name="color-scheme" content="light">\n' +
    '<meta name="supported-color-schemes" content="light">\n' +
    `<title>${escapeHtml(input.subject)}</title>\n` +
    '<style>\n' +
    'body{margin:0;padding:0;width:100%!important;-webkit-text-size-adjust:100%}\n' +
    `.avisa-content h1,.avisa-content h2,.avisa-content h3{color:${navy}}\n` +
    `.avisa-content a{color:${navy}}\n` +
    '.avisa-content p{margin:0 0 16px}\n' +
    '@media only screen and (max-width:620px){' +
    '.avisa-card{border-radius:0!important}' +
    '.avisa-pad{padding-left:20px!important;padding-right:20px!important}}\n' +
    '</style>\n' +
    '</head>\n' +
    `<body style="margin:0;padding:0;background-color:${background}">\n` +
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" ` +
    `bgcolor="${background}" style="background-color:${background}">\n` +
    '<tr><td align="center" style="padding:24px 0">\n' +
    '<!--[if mso]><table role="presentation" width="600" cellspacing="0" cellpadding="0" ' +
    'border="0" align="center"><tr><td><![endif]-->\n' +
    `<table role="presentation" class="avisa-card" width="100%" cellspacing="0" cellpadding="0" ` +
    `border="0" bgcolor="${white}" style="max-width:600px;width:100%;background-color:${white};` +
    'border-radius:8px">\n' +
    // Header: the system that sends.
    `<tr><td class="avisa-pad" style="padding:24px 32px;border-bottom:4px solid ${navy}">` +
    `${header(input)}</td></tr>\n` +
    // Content.
    `<tr><td class="avisa-pad avisa-content" style="padding:32px;${font};font-size:16px;` +
    `line-height:24px;color:${text}">\n${bodyFragment(input.bodyHtml)}\n</td></tr>\n` +
    // Footer: Avisa.
    `<tr><td class="avisa-pad" style="padding:20px 32px 24px;border-top:1px solid ${rule};` +
    `${font};font-size:13px;line-height:20px;color:${muted}">` +
    `<p style="margin:0 0 4px">${escapeHtml(FOOTER_SENT_BY)}</p>` +
    `<p style="margin:0">${escapeHtml(replyLine(input))}</p></td></tr>\n` +
    '</table>\n' +
    '<!--[if mso]></td></tr></table><![endif]-->\n' +
    '</td></tr>\n</table>\n</body>\n</html>\n';

  const textPart =
    `${input.systemName}\n\n` +
    `${input.bodyText.replace(/\r\n?/g, '\n').trim()}\n\n` +
    `-- \n${FOOTER_SENT_BY}\n${replyLine(input)}\n`;

  return { html, text: textPart };
}
