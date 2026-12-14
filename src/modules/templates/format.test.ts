import { formatDate, formatMoney, formatNumber } from './format.js';

describe('formatDate', () => {
  it('shows a calendar date as dd/mm/yyyy', () => {
    expect(formatDate('2026-12-14')).toBe('14/12/2026');
    expect(formatDate('2027-01-05')).toBe('05/01/2027');
  });

  it('shows an instant as the date it is in São Tomé (UTC)', () => {
    expect(formatDate(new Date('2026-12-14T23:30:00Z'))).toBe('14/12/2026');
    // 00:30 in Lisbon summer time is still the 14th in São Tomé.
    expect(formatDate('2026-07-15T00:30:00+01:00')).toBe('14/07/2026');
  });

  it('refuses an invalid date', () => {
    expect(() => formatDate(new Date('nope'))).toThrow(RangeError);
  });
});

describe('formatMoney', () => {
  it.each([
    [1500, '1 500,00 STN'],
    [1500.5, '1 500,50 STN'],
    ['1500.05', '1 500,05 STN'],
    [0, '0,00 STN'],
    [999, '999,00 STN'],
    [1234567.89, '1 234 567,89 STN'],
    ['-250', '-250,00 STN'],
    ['-0.00', '0,00 STN'],
    ['0012', '12,00 STN'],
    ['12345678901234567890.99', '12 345 678 901 234 567 890,99 STN'],
  ])('%p -> %s', (amount, text) => {
    expect(formatMoney(amount)).toBe(text);
  });

  it.each([1.005, '1.234', '1,5', '1 500', 'abc', '', Number.NaN, Infinity, 1e21])(
    'refuses %p',
    (amount) => {
      expect(() => formatMoney(amount)).toThrow(RangeError);
    },
  );
});

describe('formatNumber', () => {
  it.each([
    [0, '0'],
    [42, '42'],
    [1500, '1 500'],
    [1500.25, '1 500,25'],
    [-1234567, '-1 234 567'],
    [0.5, '0,5'],
  ])('%p -> %s', (value, text) => {
    expect(formatNumber(value)).toBe(text);
  });

  it.each([Number.NaN, Infinity, 1e21, 1e-7])('refuses %p', (value) => {
    expect(() => formatNumber(value)).toThrow(RangeError);
  });
});
