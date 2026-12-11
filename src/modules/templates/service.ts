/**
 * TemplateService: turns a template version and the caller's variables into the content
 * of each channel. POST /notifications (T1.3) calls it once the template has been found
 * among the calling system's own; it never looks templates up itself.
 *
 * T1.5 implements the real one: a logic-less template language, typed variables,
 * GSM-7 transliteration and part counting for SMS. Until then placeholderTemplateService()
 * stands in, so the template path works end to end.
 */
import { ValidationError } from '../../http/errors.js';
import type { TemplateVersionRecord } from './repository.js';

export type TemplateChannel = 'sms' | 'email' | 'inapp';

export type TemplateVariables = Readonly<Record<string, string | number | boolean>>;

/** Content per channel; only the channels asked for are present. */
export interface RenderedContent {
  sms?: { text: string };
  email?: { subject: string; text: string | null; html: string | null };
  inapp?: { title: string | null; body: string };
}

export interface TemplateService {
  /**
   * Renders the requested channels. The template is known to support each of them.
   * Throws ValidationError (400) for missing or invalid variables, with pointers under
   * /variables.
   */
  render(
    template: TemplateVersionRecord,
    variables: TemplateVariables,
    channels: readonly TemplateChannel[],
  ): Promise<RenderedContent>;
}

/** The channels a template version has content for. */
export function templateChannels(template: TemplateVersionRecord): Set<TemplateChannel> {
  const channels = new Set<TemplateChannel>();
  if (template.smsText !== null) channels.add('sms');
  if (template.emailSubject !== null) channels.add('email');
  if (template.inappBody !== null) channels.add('inapp');
  return channels;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

/**
 * Stand-in until T1.5: replaces {{name}} with the variable's value (HTML-escaped in
 * e-mail HTML) and refuses a template that uses a variable the request does not give.
 * No types, no formatting, no GSM-7.
 */
export function placeholderTemplateService(): TemplateService {
  return {
    render(template, variables, channels) {
      const missing = new Set<string>();
      const fill = (source: string, escape: (value: string) => string = (v) => v): string =>
        source.replace(PLACEHOLDER, (_match, name: string) => {
          const value = variables[name];
          if (value === undefined) {
            missing.add(name);
            return '';
          }
          return escape(String(value));
        });
      const fillOrNull = (source: string | null, escape?: (value: string) => string) =>
        source === null ? null : fill(source, escape);

      const content: RenderedContent = {};
      for (const channel of channels) {
        if (channel === 'sms' && template.smsText !== null) {
          content.sms = { text: fill(template.smsText) };
        }
        if (channel === 'email' && template.emailSubject !== null) {
          content.email = {
            subject: fill(template.emailSubject),
            text: fillOrNull(template.emailText),
            html: fillOrNull(template.emailHtml, escapeHtml),
          };
        }
        if (channel === 'inapp' && template.inappBody !== null) {
          content.inapp = {
            title: fillOrNull(template.inappTitle),
            body: fill(template.inappBody),
          };
        }
      }

      if (missing.size > 0) {
        return Promise.reject(
          new ValidationError(
            [...missing].sort().map((name) => ({
              location: 'body' as const,
              pointer: `/variables/${name}`,
              detail: 'Variável em falta: o modelo usa-a.',
            })),
          ),
        );
      }
      return Promise.resolve(content);
    },
  };
}
