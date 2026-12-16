import { AlertNotifier, AlertService, DeviceAlert, MemoryAlertStore } from './alerts';

describe('AlertNotifier', () => {
  const alert: DeviceAlert = {
    id: 'a-1',
    deviceId: 'SN-1',
    rule: 'BATTERY_CRITICAL',
    severity: 'CRITICAL',
    reason: 'Battery below 20%',
    value: 12,
    status: 'OPEN',
    openedAt: '2026-12-15T10:00:00.000Z',
    acknowledgedAt: null,
    acknowledgedBy: null,
    resolvedAt: null,
    resolvedBy: null,
    note: null,
  };
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('posts a chat-ready message with the alert and a link to the portal', async () => {
    await new AlertNotifier('https://hooks.example/abc', 'https://portal.example/').notify(
      'opened',
      alert,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://hooks.example/abc');
    expect(JSON.parse(init.body)).toEqual({
      text: 'CRITICAL: SN-1 - Battery below 20% https://portal.example/alerts',
      event: 'opened',
      alert,
    });
  });

  it('sends nothing without a webhook', async () => {
    await new AlertNotifier('', '').notify('opened', alert);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not throw when the webhook fails', async () => {
    fetchMock.mockRejectedValue(new Error('connection refused'));
    await expect(
      new AlertNotifier('https://hooks.example/abc', '').notify('resolved', alert),
    ).resolves.toBeUndefined();
  });

  it('announces an alert once when it opens and once when it resolves', async () => {
    const notifier = new AlertNotifier('https://hooks.example/abc', '');
    const notify = jest.spyOn(notifier, 'notify');
    const service = new AlertService(new MemoryAlertStore(), notifier);

    await service.evaluate('SN-2', { id: 'r1', deviceId: 'SN-2', timestamp: '', battery: 10 });
    await service.evaluate('SN-2', { id: 'r2', deviceId: 'SN-2', timestamp: '', battery: 9 });
    await service.evaluate('SN-2', { id: 'r3', deviceId: 'SN-2', timestamp: '', battery: 90 });

    expect(notify.mock.calls.map(([event]) => event)).toEqual(['opened', 'resolved']);
  });
});
