/**
 * HTML pieces shared by the e-mail layout (layout.ts) and the template renderer
 * (modules/templates/service.ts): escaping, Avisa's colours and the button.
 */

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Safe in text and in a quoted attribute. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

/**
 * Avisa's e-mail colours. On white: text 17.9:1, navy 14.3:1, muted 7.6:1 (WCAG AAA
 * for body text is 7:1); white on navy 14.3:1.
 */
export const EMAIL_COLOURS = {
  navy: '#0B2559',
  text: '#0F172A',
  muted: '#475569',
  rule: '#E2E8F0',
  background: '#F1F5F9',
  white: '#FFFFFF',
} as const;

export const EMAIL_FONT = "Arial, 'Helvetica Neue', Helvetica, sans-serif";

/** A button that works without images or CSS classes, Outlook included. */
export function emailButtonHtml(text: string, url: string): string {
  const { navy, white } = EMAIL_COLOURS;
  return (
    '<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:24px 0">' +
    `<tr><td bgcolor="${navy}" style="border-radius:6px;background-color:${navy}">` +
    `<a href="${escapeHtml(url)}" target="_blank" style="display:inline-block;padding:12px 24px;` +
    `font-family:${EMAIL_FONT};font-size:16px;font-weight:bold;line-height:20px;color:${white};` +
    `text-decoration:none;border-radius:6px">${escapeHtml(text)}</a></td></tr></table>`
  );
}
