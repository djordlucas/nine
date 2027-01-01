import { describe, expect, it } from 'vitest';
import { until } from './format';

const now = new Date('2026-12-31T12:00:00Z').getTime();
const iso = (ms: number) => new Date(ms).toISOString();

describe('until', () => {
  it('counts down to an expiry', () => {
    expect(until(iso(now + 30_000), now)).toBe('in 30s');
    expect(until(iso(now + 5 * 60_000), now)).toBe('in 5 min');
    expect(until(iso(now + 3 * 3600_000), now)).toBe('in 3 h');
    expect(until(iso(now + 2 * 86400_000), now)).toBe('in 2 d');
  });
  it('says expired once past', () => {
    expect(until(iso(now - 1000), now)).toBe('expired');
    expect(until(iso(now), now)).toBe('expired');
  });
  it('is empty without a time', () => {
    expect(until(undefined, now)).toBe('');
    expect(until('not a date', now)).toBe('');
  });
});
