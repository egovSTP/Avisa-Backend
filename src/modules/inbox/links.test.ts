import { describe, expect, it } from '@jest/globals';
import { isAllowedInappLink } from './links.js';

const domains = ['gov.st', 'inic.st'];

describe('isAllowedInappLink', () => {
  it.each([
    'https://gov.st',
    'https://govpay.gov.st/ordens/GP-1',
    'https://a.b.gov.st/x?y=1#z',
    'https://GOVPAY.GOV.ST/',
    'https://inic.st:8443/caixa',
  ])('allows %s', (link) => {
    expect(isAllowedInappLink(link, domains)).toBe(true);
  });

  it.each([
    ['plain http', 'http://govpay.gov.st/'],
    ['another domain', 'https://example.org/'],
    ['a look-alike domain', 'https://evilgov.st/'],
    ['the domain as a subdomain elsewhere', 'https://gov.st.example.org/'],
    ['credentials before the host', 'https://gov.st@example.org/'],
    ['a user name on an allowed host', 'https://user@govpay.gov.st/'],
    ['javascript', 'javascript:alert(1)'],
    ['not a URL', 'govpay.gov.st/ordens'],
  ])('refuses %s', (_case, link) => {
    expect(isAllowedInappLink(link, domains)).toBe(false);
  });

  it('refuses everything with no domain configured', () => {
    expect(isAllowedInappLink('https://gov.st/', [])).toBe(false);
  });
});
