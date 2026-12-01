import { createHash } from 'node:crypto';
import { executeOtaCommand } from './ota-executor';

describe('executeOtaCommand', () => {
  it('rejects firmware with an invalid checksum', async () => {
    const firmware = Buffer.from('test-firmware');
    const result = await executeOtaCommand(
      {
        campaignId: 'campaign-1',
        firmwareId: 'firmware-1',
        modelId: 'model-1',
        version: '2.0.0',
        downloadUrl: 'https://example.test/firmware.bin',
        sha256Checksum: 'not-the-real-checksum',
        signature: '',
      },
      '',
      '1.0.0',
      async () => new Response(firmware) as typeof Response.prototype,
    );

    expect(result.status).toBe('FAILED');
    expect(result.errorMessage).toContain('Checksum mismatch');
  });

  it('accepts firmware with a valid checksum', async () => {
    const firmware = Buffer.from('test-firmware');
    const checksum = createHash('sha256').update(firmware).digest('hex');
    const result = await executeOtaCommand(
      {
        campaignId: 'campaign-1',
        firmwareId: 'firmware-1',
        modelId: 'model-1',
        version: '2.0.0',
        downloadUrl: 'https://example.test/firmware.bin',
        sha256Checksum: checksum,
        signature: '',
      },
      '',
      '1.0.0',
      async () => new Response(firmware),
    );

    expect(result.status).toBe('SUCCESS');
    expect(result.firmwareVersion).toBe('2.0.0');
  });

  it('retains the current firmware version for a successful rollback command', async () => {
    const firmware = Buffer.from('rollback-firmware');
    const checksum = createHash('sha256').update(firmware).digest('hex');
    const result = await executeOtaCommand(
      {
        campaignId: 'campaign-1',
        firmwareId: 'firmware-1',
        modelId: 'model-1',
        version: '1.0.0',
        downloadUrl: 'https://example.test/rollback.bin',
        sha256Checksum: checksum,
        signature: '',
        rollback: true,
      },
      '',
      '2.0.0',
      async () => new Response(firmware),
    );

    expect(result.status).toBe('SUCCESS');
    expect(result.firmwareVersion).toBe('2.0.0');
  });
});
