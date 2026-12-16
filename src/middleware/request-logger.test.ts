import { loggedPath } from './request-logger.js';

describe('loggedPath', () => {
  it('keeps the query string of an ordinary path (the redaction layer masks it)', () => {
    expect(loggedPath('/admin/notifications/search?limit=5')).toBe(
      '/admin/notifications/search?limit=5',
    );
  });

  it('drops the query of a person lookup, however the path is written', () => {
    for (const url of [
      '/admin/people?email=ana.costa%40inic.gov.st',
      '/admin/people/?email=ana.costa%40inic.gov.st',
      '/Admin/People?email=ana.costa%40inic.gov.st',
    ]) {
      expect(loggedPath(url)).not.toContain('email');
    }
  });
});
