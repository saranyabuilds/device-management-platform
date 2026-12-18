import { parseDuration } from './duration';

describe('parseDuration', () => {
  it('supports milliseconds, seconds, minutes, and hours', () => {
    expect(parseDuration('250ms')).toBe(250);
    expect(parseDuration('5s')).toBe(5000);
    expect(parseDuration('2m')).toBe(120_000);
    expect(parseDuration('1h')).toBe(3_600_000);
  });

  it('refuses anything else', () => {
    expect(() => parseDuration('5 seconds')).toThrow('Invalid duration');
  });
});
