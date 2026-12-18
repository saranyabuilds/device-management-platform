import { MemoryTelemetryStore, rollUp, TelemetryRecord } from './telemetry-store';

function reading(deviceId: string, timestamp: string, values: Partial<TelemetryRecord>) {
  return { id: `${deviceId}-${timestamp}`, deviceId, timestamp, ...values } as TelemetryRecord;
}

describe('rollUp', () => {
  it('aggregates readings per device and hour, skipping metrics a reading lacks', () => {
    const rows = rollUp([
      reading('A', '2026-01-01T10:05:00.000Z', { battery: 80, temperatureCelsius: 30 }),
      reading('A', '2026-01-01T10:45:00.000Z', { battery: 70 }),
      reading('A', '2026-01-01T11:00:00.000Z', { battery: 60 }),
      reading('B', '2026-01-01T10:10:00.000Z', {}),
    ]);

    expect(rows).toEqual([
      {
        deviceId: 'A',
        hour: '2026-01-01T10:00:00.000Z',
        samples: 2,
        metrics: {
          battery: { min: 70, avg: 75, max: 80 },
          temperatureCelsius: { min: 30, avg: 30, max: 30 },
        },
      },
      { deviceId: 'B', hour: '2026-01-01T10:00:00.000Z', samples: 1, metrics: {} },
      {
        deviceId: 'A',
        hour: '2026-01-01T11:00:00.000Z',
        samples: 1,
        metrics: { battery: { min: 60, avg: 60, max: 60 } },
      },
    ]);
  });
});

describe('MemoryTelemetryStore.hourly', () => {
  it('returns complete hours in the range, oldest first, without the current hour', async () => {
    const store = new MemoryTelemetryStore();
    const hour = 3_600_000;
    const currentHour = Math.floor(Date.now() / hour) * hour;
    const at = (offset: number) => new Date(currentHour + offset).toISOString();
    for (const [offset, battery] of [
      [-3 * hour + 60_000, 50],
      [-2 * hour + 60_000, 40],
      [-hour + 60_000, 30],
      [60_000, 20],
    ]) {
      await store.save(reading('A', at(offset), { battery }), 'seen');
    }

    const rows = await store.hourly(
      'A',
      new Date(currentHour - 2 * hour),
      new Date(currentHour + hour),
      10,
    );

    expect(rows.map((row) => [row.hour, row.metrics.battery?.avg])).toEqual([
      [at(-2 * hour), 40],
      [at(-hour), 30],
    ]);
  });
});
