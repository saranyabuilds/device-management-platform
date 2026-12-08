import { initialMetrics, nextMetrics, recoveredMetrics } from './device-telemetry';

describe('device telemetry', () => {
  const fixed = () => 0.5;

  it('starts devices in a healthy range', () => {
    const metrics = initialMetrics(fixed);
    expect(metrics.battery).toBeGreaterThanOrEqual(55);
    expect(metrics.temperatureCelsius).toBeLessThan(45);
    expect(metrics.cpuUsagePercent).toBeLessThan(40);
  });

  it('drains the battery slowly and runs hotter while installing', () => {
    const start = initialMetrics(fixed);
    const idle = nextMetrics(start, 5, {}, fixed);
    const busy = nextMetrics(start, 5, { busy: true }, fixed);
    expect(idle.battery).toBeLessThan(start.battery);
    expect(busy.battery).toBeLessThan(idle.battery);
    expect(busy.cpuUsagePercent).toBeGreaterThan(idle.cpuUsagePercent);
    expect(busy.temperatureCelsius).toBeGreaterThan(idle.temperatureCelsius);
  });

  it('applies faults that cross the dashboard alert thresholds', () => {
    const faulty = nextMetrics(
      initialMetrics(fixed),
      5,
      { faults: new Set(['battery', 'temperature', 'cpu'] as const) },
      fixed,
    );
    expect(faulty.battery).toBeLessThan(20);
    expect(faulty.temperatureCelsius).toBeGreaterThan(75);
    expect(faulty.cpuUsagePercent).toBeGreaterThan(90);
  });

  it('returns to healthy readings after recovery', () => {
    const faulty = nextMetrics(
      initialMetrics(fixed),
      5,
      { faults: new Set(['battery', 'temperature'] as const) },
      fixed,
    );
    const recovered = recoveredMetrics(faulty, fixed);
    expect(recovered.battery).toBeGreaterThanOrEqual(30);
    expect(recovered.temperatureCelsius).toBeLessThan(75);
  });
});
