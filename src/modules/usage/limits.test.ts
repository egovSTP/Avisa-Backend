import { crossings, secondsUntilUtcMidnight, UsageLimitError } from './limits.js';

describe('crossings', () => {
  it('warns once when a request takes the counter to 80% of the limit', () => {
    expect(crossings('sms-parts-per-day', 70, 80, 100)).toEqual([
      { limit: 'sms-parts-per-day', percent: 80, used: 80, max: 100 },
    ]);
    expect(crossings('sms-parts-per-day', 80, 85, 100)).toEqual([]);
    expect(crossings('sms-parts-per-day', 10, 20, 100)).toEqual([]);
  });

  it('warns at 100% too, and at both when one request crosses both', () => {
    expect(crossings('emails-per-day', 90, 100, 100)).toEqual([
      { limit: 'emails-per-day', percent: 100, used: 100, max: 100 },
    ]);
    expect(crossings('emails-per-day', 0, 5, 5)).toEqual([
      { limit: 'emails-per-day', percent: 80, used: 5, max: 5 },
      { limit: 'emails-per-day', percent: 100, used: 5, max: 5 },
    ]);
  });

  it('says nothing for a limit of 0 or a request that adds nothing', () => {
    expect(crossings('emails-per-day', 0, 0, 0)).toEqual([]);
    expect(crossings('emails-per-day', 90, 90, 100)).toEqual([]);
  });
});

describe('secondsUntilUtcMidnight', () => {
  it('counts to the next midnight in UTC, at least one second', () => {
    expect(secondsUntilUtcMidnight(new Date('2026-12-15T23:59:00.000Z'))).toBe(60);
    expect(secondsUntilUtcMidnight(new Date('2026-12-15T00:00:00.000Z'))).toBe(86_400);
    expect(secondsUntilUtcMidnight(new Date('2026-12-15T23:59:59.999Z'))).toBe(1);
  });
});

describe('UsageLimitError', () => {
  it('is a 429 that names the limit and carries Retry-After', () => {
    const error = new UsageLimitError('requests-per-minute', 10, 42, 'Repita mais tarde.');
    expect(error.status).toBe(429);
    expect(error.type).toBe('urn:avisa:problem:usage-limit-exceeded');
    expect(error.headers).toEqual({ 'Retry-After': '42' });
    expect(error.extensions).toEqual({ limit: 'requests-per-minute', max: 10, retryAfter: 42 });
  });
});
