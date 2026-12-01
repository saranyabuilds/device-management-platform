import { TelemetryService } from './telemetry.service';

describe('TelemetryService', () => {
  let service: TelemetryService;

  beforeEach(() => {
    service = new TelemetryService();
  });

  it('ingests device telemetry and exposes firmware distribution', async () => {
    await service.ingest({
      deviceId: 'SN-001',
      timestamp: '2026-12-01T10:00:00Z',
      kind: 'telemetry',
      payload: {
        firmwareVersion: '2.0.0',
        battery: 80,
        cpuUsagePercent: 40,
        temperatureCelsius: 30,
      },
    });

    const summary = service.getSummary();
    expect(summary.totalDevicesReporting).toBe(1);
    expect(summary.firmwareDistribution['2.0.0']).toBe(1);
  });

  it('increments online device count for heartbeat events', async () => {
    await service.ingest({
      deviceId: 'SN-002',
      timestamp: '2026-12-01T10:01:00Z',
      kind: 'heartbeat',
      payload: { status: 'ONLINE', firmwareVersion: '1.0.0' },
    });

    expect(service.getSummary().onlineDeviceCount).toBe(1);
  });

  it('creates battery and temperature health alerts', async () => {
    await service.ingest({
      deviceId: 'SN-003',
      timestamp: '2026-12-01T10:02:00Z',
      kind: 'telemetry',
      payload: { battery: 10, temperatureCelsius: 80 },
    });

    const alerts = service.getSummary().healthAlerts;
    expect(
      alerts.some((alert) => alert.deviceId === 'SN-003' && alert.reason.includes('Battery')),
    ).toBe(true);
    expect(
      alerts.some((alert) => alert.deviceId === 'SN-003' && alert.reason.includes('Temperature')),
    ).toBe(true);
  });

  it('returns recent device history in reverse chronological order', async () => {
    await service.ingest({
      deviceId: 'SN-004',
      timestamp: '2026-12-01T10:00:00Z',
      payload: { battery: 80 },
    });
    await service.ingest({
      deviceId: 'SN-004',
      timestamp: '2026-12-01T10:01:00Z',
      payload: { battery: 70 },
    });

    const history = service.getDeviceHistory('SN-004', 10);
    expect(history).toHaveLength(2);
    expect(history[0].battery).toBe(70);
  });
});
