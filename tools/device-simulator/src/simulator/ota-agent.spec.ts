import { createAgentDevices, parseOtaAgentConfig, simulatedFailure } from './ota-agent';

describe('OTA agent', () => {
  it('parses options for a demo fleet', () => {
    const config = parseOtaAgentConfig(
      [
        '--count',
        '3',
        '--model',
        'FMW2',
        '--fail-versions',
        '2.2.0, 2.3.0',
        '--install-time',
        '1s-2s',
      ],
      {},
    );
    expect(config.count).toBe(3);
    expect(config.model).toBe('FMW2');
    expect(config.failVersions).toEqual(['2.2.0', '2.3.0']);
    expect(config.minInstallMs).toBe(1000);
    expect(config.maxInstallMs).toBe(2000);
  });

  it('parses telemetry options with sensible defaults', () => {
    expect(parseOtaAgentConfig([], {})).toMatchObject({
      telemetryIntervalMs: 5000,
      heartbeatIntervalMs: 15000,
      controlPort: 3010,
      controlHost: '127.0.0.1',
    });
    expect(parseOtaAgentConfig([], { OTA_AGENT_CONTROL_HOST: '0.0.0.0' }).controlHost).toBe(
      '0.0.0.0',
    );
    expect(parseOtaAgentConfig(['--control-host', '0.0.0.0'], {}).controlHost).toBe('0.0.0.0');
    expect(
      parseOtaAgentConfig(['--telemetry-interval', '2s', '--control-port', '0'], {}),
    ).toMatchObject({ telemetryIntervalMs: 2000, controlPort: 0 });
  });

  it('names devices after the model and spreads them across locations', () => {
    const devices = createAgentDevices(
      parseOtaAgentConfig(['--count', '4', '--model', 'FMW2'], {}),
    );
    expect(devices.map((device) => device.serialNumber)).toEqual([
      'SIM-FMW2-001',
      'SIM-FMW2-002',
      'SIM-FMW2-003',
      'SIM-FMW2-004',
    ]);
    expect(devices.map((device) => device.location)).toEqual([
      'berlin',
      'munich',
      'hamburg',
      'berlin',
    ]);
  });

  it('fails installs of a known-bad version but never a rollback', () => {
    const config = { failVersions: ['2.2.0'], failRate: 0 };
    expect(simulatedFailure({ version: '2.2.0' }, config)).toContain('boot check');
    expect(simulatedFailure({ version: '2.2.0', rollback: true }, config)).toBeNull();
    expect(simulatedFailure({ version: '2.1.0' }, config)).toBeNull();
  });

  it('applies the random failure rate', () => {
    const config = { failVersions: [], failRate: 50 };
    expect(simulatedFailure({ version: '1.0.0' }, config, () => 0.1)).not.toBeNull();
    expect(simulatedFailure({ version: '1.0.0' }, config, () => 0.9)).toBeNull();
  });
});
