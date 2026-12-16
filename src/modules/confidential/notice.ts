/**
 * What a confidential message (T9.2, ADR 0011) shows outside its owner's opened item: the
 * fixed SMS and e-mail notice (with a plain link to the inbox page, never a token: the
 * person signs in with Autentica), and the titles the inbox lists it under.
 */

/** The inbox list's title for a confidential item: never its own title. */
export function confidentialTitle(systemDisplayName: string): string {
  return `Mensagem confidencial de ${systemDisplayName}`;
}

/** A confidential item whose content was purged (CONFIDENTIAL_RETENTION_DAYS). */
export const CONFIDENTIAL_EXPIRED_TITLE = 'Mensagem expirada';

export interface ConfidentialNotice {
  /** Before GSM-7: the notification service converts and measures it like any text. */
  sms: string;
  email: { subject: string; text: string };
}

/** The notice for SMS and e-mail: who sent something, and where to read it. */
export function confidentialNotice(
  systemDisplayName: string,
  inboxUrl: string,
): ConfidentialNotice {
  const line = `Tem uma nova mensagem de ${systemDisplayName}. Entre no Avisa para a ler.`;
  return {
    sms: `Tem uma nova mensagem de ${systemDisplayName}. Entre no Avisa para a ler: ${inboxUrl}`,
    email: {
      subject: `Nova mensagem de ${systemDisplayName}`,
      text:
        `${line}\n\n${inboxUrl}\n\n` +
        'Por segurança, a mensagem não segue neste e-mail: só pode ser lida na sua caixa no ' +
        'Avisa, depois de entrar com a sua conta do Autentica. O Avisa nunca lhe pede a ' +
        'palavra-passe por e-mail.',
    },
  };
}

/** FRONTEND_URL and INBOX_PAGE_PATH: the page the notice links to. */
export function inboxPageUrl(frontendUrl: string, path: string): string {
  return new URL(path, frontendUrl).toString();
}
