import { matchesRules, RegistryDevice } from './device-registry.service';

describe('matchesRules', () => {
  const device: RegistryDevice = {
    id: 'SN-1',
    serialNumber: 'SN-1',
    modelId: 'SENSOR-HUB-X1',
    firmwareVersion: '1.9.0',
    location: 'Berlin',
    customerId: 'acme',
    lastSeenAt: '2026-12-04T10:00:00',
  };

  it('matches model case-insensitively', () => {
    expect(
      matchesRules(device, [{ ruleType: 'model', operator: '=', value: 'sensor-hub-x1' }]),
    ).toBe(true);
    expect(matchesRules(device, [{ ruleType: 'model', operator: '=', value: 'OTHER' }])).toBe(
      false,
    );
  });

  it('compares firmware versions semantically, not as text', () => {
    expect(matchesRules(device, [{ ruleType: 'version', operator: '<', value: '1.10.0' }])).toBe(
      true,
    );
    expect(matchesRules(device, [{ ruleType: 'version', operator: '>=', value: '2.0.0' }])).toBe(
      false,
    );
  });

  it('supports "is one of" lists and requires every rule to match', () => {
    const rules = [
      { ruleType: 'location' as const, operator: 'in' as const, value: 'munich, berlin' },
      { ruleType: 'group' as const, operator: '=' as const, value: 'acme' },
    ];
    expect(matchesRules(device, rules)).toBe(true);
    expect(matchesRules({ ...device, customerId: 'other' }, rules)).toBe(false);
  });

  it('compares last-reported dates', () => {
    expect(
      matchesRules(device, [
        { ruleType: 'last_reported', operator: '>', value: '2026-12-01T00:00:00Z' },
      ]),
    ).toBe(true);
  });
});
