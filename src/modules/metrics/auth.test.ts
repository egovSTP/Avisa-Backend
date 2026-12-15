import { metricsAccess } from './auth.js';

const TOKEN = 'a'.repeat(32) + 'Z';

test('no token configured: /metrics is off, whatever the caller sends', () => {
  expect(metricsAccess(undefined, `Bearer ${TOKEN}`)).toBe('off');
  expect(metricsAccess(undefined, undefined)).toBe('off');
});

test('only "Bearer <the token>" is let in', () => {
  expect(metricsAccess(TOKEN, `Bearer ${TOKEN}`)).toBe('ok');
  expect(metricsAccess(TOKEN, `bearer ${TOKEN}`)).toBe('ok');
  expect(metricsAccess(TOKEN, undefined)).toBe('unauthorized');
  expect(metricsAccess(TOKEN, TOKEN)).toBe('unauthorized');
  expect(metricsAccess(TOKEN, `Basic ${TOKEN}`)).toBe('unauthorized');
  expect(metricsAccess(TOKEN, `Bearer ${TOKEN}x`)).toBe('unauthorized');
  expect(metricsAccess(TOKEN, `Bearer ${TOKEN.slice(1)}`)).toBe('unauthorized');
  expect(metricsAccess(TOKEN, `Bearer ${TOKEN} extra`)).toBe('unauthorized');
});
