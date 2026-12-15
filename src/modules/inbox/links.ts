/**
 * Which links an in-app notification may carry (T6.1): https, on a State domain from
 * INAPP_LINK_DOMAINS. The inbox shows the link as a button, so an address elsewhere would
 * make Avisa an open redirect to any site.
 *
 * An entry matches its own host and every host below it: gov.st allows gov.st and
 * govpay.gov.st, not evilgov.st. No user name or password in the address.
 */

/** Used when INAPP_LINK_DOMAINS is not set. */
export const DEFAULT_INAPP_LINK_DOMAINS: readonly string[] = ['gov.st'];

export function isAllowedInappLink(link: string, domains: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}
