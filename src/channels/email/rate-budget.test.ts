import { emailRateBudget } from './rate-budget.js';

describe('emailRateBudget', () => {
  it.each([
    [
      { limitPerHour: 400, safetyMargin: 0.8, priorityReserve: 0.2 },
      { effective: 320, normalCap: 256 },
    ],
    [
      { limitPerHour: 800, safetyMargin: 0.8, priorityReserve: 0.2 },
      { effective: 640, normalCap: 512 },
    ],
    [
      { limitPerHour: 10, safetyMargin: 1, priorityReserve: 0 },
      { effective: 10, normalCap: 10 },
    ],
    [
      { limitPerHour: 10, safetyMargin: 1, priorityReserve: 0.2 },
      { effective: 10, normalCap: 8 },
    ],
  ])('computes the budget for %j', (config, expected) => {
    expect(emailRateBudget(config)).toEqual(expected);
  });

  it('refuses a budget with no room for a single e-mail', () => {
    expect(() =>
      emailRateBudget({ limitPerHour: 1, safetyMargin: 0.5, priorityReserve: 0 }),
    ).toThrow(RangeError);
  });

  it('refuses a reserve that leaves no room for normal e-mail', () => {
    expect(() =>
      emailRateBudget({ limitPerHour: 1, safetyMargin: 1, priorityReserve: 0.2 }),
    ).toThrow(RangeError);
  });
});
