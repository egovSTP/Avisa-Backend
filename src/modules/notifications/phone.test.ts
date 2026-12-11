import { normalizeStpPhone } from './phone.js';

describe('normalizeStpPhone', () => {
  it.each([
    ['9912345', '+2399912345'],
    ['991 2345', '+2399912345'],
    ['+239 991 2345', '+2399912345'],
    ['+239-991-23-45', '+2399912345'],
    ['00239 9912345', '+2399912345'],
    ['2399812345', '+2399812345'],
    ['(+239) 990.12.34', '+2399901234'],
    ['  9912345  ', '+2399912345'],
  ])('normalises %p to E.164', (input, e164) => {
    expect(normalizeStpPhone(input)).toEqual({ ok: true, e164 });
  });

  it.each([
    ['2221234', 'fixed-line'],
    ['+239 222 1234', 'fixed-line'],
    ['+351912345678', 'foreign'],
    ['0035191234567', 'foreign'],
    ['991234', 'invalid'],
    ['99123456', 'invalid'],
    ['+23999123456', 'invalid'],
    ['8912345', 'invalid'],
    ['99l2345', 'invalid'],
    ['+', 'invalid'],
    ['', 'invalid'],
  ])('refuses %p (%s)', (input, problem) => {
    expect(normalizeStpPhone(input)).toEqual({ ok: false, problem });
  });
});
