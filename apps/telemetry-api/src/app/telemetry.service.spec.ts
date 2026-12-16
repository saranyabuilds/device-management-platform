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

    const summary = await service.getSummary();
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

    expect((await service.getSummary()).onlineDeviceCount).toBe(1);
  });

  it('creates battery and temperature health alerts', async () => {
    await service.ingest({
      deviceId: 'SN-003',
      timestamp: '2026-12-01T10:02:00Z',
      kind: 'telemetry',
      payload: { battery: 10, temperatureCelsius: 80 },
    });

    const alerts = (await service.getSummary()).healthAlerts;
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

    const history = await service.getDeviceHistory('SN-004', 10);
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

    const summary = await service.getSummary();
    expect(summary.healthAlerts).toEqual([
      expect.objectContaining({
        deviceId: 'SN-005',
        severity: 'CRITICAL',
        reason: 'Battery below 20%',
        status: 'OPEN',
      }),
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
      expect((await service.getSummary()).onlineDeviceCount).toBe(1);

      jest.setSystemTime(new Date('2026-12-07T10:02:00Z'));
      const summary = await service.getSummary();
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

    const recent = (await service.getSummary()).recentTelemetry;
    expect(recent).toHaveLength(50);
    expect(recent[0].timestamp).toBe('2026-12-07T10:59:00.000Z');
    expect(recent.some((record) => record.deviceId === 'SN-LATE')).toBe(true);
    const timestamps = recent.map((record) => record.timestamp);
    expect([...timestamps].sort().reverse()).toEqual(timestamps);
  });

  describe('alerts', () => {
    const reading = (deviceId: string, payload: Record<string, unknown>) =>
      service.ingest({ deviceId, kind: 'telemetry', payload });

    it('opens one alert per condition, however many readings repeat it', async () => {
      await reading('SN-A1', { battery: 15 });
      await reading('SN-A1', { battery: 14 });

      const alerts = await service.listAlerts({ deviceId: 'SN-A1' });
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ rule: 'BATTERY_CRITICAL', value: 15, status: 'OPEN' });
    });

    it('resolves the alert itself when the readings return to normal', async () => {
      await reading('SN-A2', { cpuUsagePercent: 95 });
      await reading('SN-A2', { cpuUsagePercent: 40 });

      expect(await service.listAlerts({ deviceId: 'SN-A2' })).toEqual([]);
      const [resolved] = await service.listAlerts({ deviceId: 'SN-A2', status: 'all' });
      expect(resolved).toMatchObject({ status: 'RESOLVED', resolvedBy: 'system' });
    });

    it('moves from a battery warning to a critical alert as the battery drains', async () => {
      await reading('SN-A3', { battery: 25 });
      await reading('SN-A3', { battery: 15 });

      const active = await service.listAlerts({ deviceId: 'SN-A3' });
      expect(active.map((alert) => alert.rule)).toEqual(['BATTERY_CRITICAL']);
    });

    it('keeps an acknowledged alert active and records who acknowledged it', async () => {
      await reading('SN-A4', { temperatureCelsius: 80 });
      const [alert] = await service.listAlerts({ deviceId: 'SN-A4' });

      const acknowledged = await service.acknowledgeAlert(alert.id, 'ops@example.com', 'On site');

      expect(acknowledged).toMatchObject({
        status: 'ACKNOWLEDGED',
        acknowledgedBy: 'ops@example.com',
        note: 'On site',
      });
      expect((await service.getSummary()).healthAlerts).toEqual([
        expect.objectContaining({ id: alert.id, status: 'ACKNOWLEDGED' }),
      ]);
    });

    it('lets a person resolve an alert, and opens a new one if the problem persists', async () => {
      await reading('SN-A5', { memoryUsagePercent: 95 });
      const [alert] = await service.listAlerts({ deviceId: 'SN-A5' });

      const resolved = await service.resolveAlert(alert.id, 'ops@example.com', null);
      expect(resolved).toMatchObject({ status: 'RESOLVED', resolvedBy: 'ops@example.com' });
      expect(await service.listAlerts({ deviceId: 'SN-A5' })).toEqual([]);

      await reading('SN-A5', { memoryUsagePercent: 96 });
      const [reopened] = await service.listAlerts({ deviceId: 'SN-A5' });
      expect(reopened.id).not.toBe(alert.id);
    });

    it('returns null for an unknown alert', async () => {
      expect(await service.acknowledgeAlert('missing', 'ops@example.com', null)).toBeNull();
      expect(await service.resolveAlert('missing', 'ops@example.com', null)).toBeNull();
    });
  });
});
