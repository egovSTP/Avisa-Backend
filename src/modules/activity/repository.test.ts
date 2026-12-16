import { addDays, bucketStarts, daysBetween, granularityOf, previousPeriod } from './repository.js';

describe('activity periods', () => {
  it('picks hours for a day, days up to 92 days, weeks beyond', () => {
    expect(granularityOf('2026-12-15', '2026-12-15')).toBe('hour');
    expect(granularityOf('2026-12-01', '2026-12-31')).toBe('day');
    expect(granularityOf('2026-01-01', '2026-04-02')).toBe('day');
    expect(granularityOf('2026-01-01', '2026-04-03')).toBe('week');
  });

  it('counts days and moves across months and leap days', () => {
    expect(daysBetween('2026-12-15', '2026-12-15')).toBe(0);
    expect(daysBetween('2024-02-28', '2024-03-01')).toBe(2);
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('the period before has the same length and ends the day before', () => {
    expect(previousPeriod('2026-12-10', '2026-12-16')).toEqual({
      from: '2026-12-03',
      to: '2026-12-09',
    });
    expect(previousPeriod('2026-12-16', '2026-12-16')).toEqual({
      from: '2026-12-15',
      to: '2026-12-15',
    });
  });

  it('lists every bucket: 24 hours, each day, or each week from its Monday', () => {
    const hours = bucketStarts('2026-12-16', '2026-12-16', 'hour');
    expect(hours).toHaveLength(24);
    expect(hours[23]).toBe('2026-12-16T23:00:00Z');
    expect(bucketStarts('2026-12-30', '2027-01-02', 'day')).toEqual([
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ]);
    // 16 December 2026 is a Wednesday: its week starts on Monday the 14th.
    expect(bucketStarts('2026-12-16', '2026-12-31', 'week')).toEqual([
      '2026-12-14',
      '2026-12-21',
      '2026-12-28',
    ]);
  });
});
