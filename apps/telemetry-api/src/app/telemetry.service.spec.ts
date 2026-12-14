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

  it('keeps a battery alert after a heartbeat that carries no battery reading', async () => {
    await service.ingest({
      deviceId: 'SN-005',
      kind: 'telemetry',
      payload: { battery: 12 },
    });
    await service.ingest({
      deviceId: 'SN-005',
      kind: 'heartbeat',
      payload: { status: 'ONLINE', firmwareVersion: '2.1.0' },
    });

    const summary = service.getSummary();
    expect(summary.healthAlerts).toEqual([
      { deviceId: 'SN-005', severity: 'CRITICAL', reason: 'Battery below 20%' },
    ]);
    expect(summary.firmwareDistribution['2.1.0']).toBe(1);
  });

  it('counts a device as offline once its heartbeats stop', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-07T10:00:00Z') });
    try {
      await service.ingest({
        deviceId: 'SN-006',
        kind: 'heartbeat',
        payload: { status: 'ONLINE' },
      });
      expect(service.getSummary().onlineDeviceCount).toBe(1);

      jest.setSystemTime(new Date('2026-12-07T10:02:00Z'));
      const summary = service.getSummary();
      expect(summary.onlineDeviceCount).toBe(0);
      expect(summary.offlineDeviceCount).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
  it('lists the newest 50 readings first, even when they arrive out of order', async () => {
    for (let minute = 0; minute < 60; minute++) {
      await service.ingest({
        deviceId: `SN-${minute % 3}`,
        timestamp: `2026-12-07T10:${String(minute).padStart(2, '0')}:00.000Z`,
        payload: { battery: 80 },
      });
    }
    await service.ingest({
      deviceId: 'SN-LATE',
      timestamp: '2026-12-07T10:30:30.000Z',
      payload: { battery: 80 },
    });

    const recent = service.getSummary().recentTelemetry;
    expect(recent).toHaveLength(50);
    expect(recent[0].timestamp).toBe('2026-12-07T10:59:00.000Z');
    expect(recent.some((record) => record.deviceId === 'SN-LATE')).toBe(true);
    const timestamps = recent.map((record) => record.timestamp);
    expect([...timestamps].sort().reverse()).toEqual(timestamps);
  });
});
