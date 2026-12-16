import { Test, TestingModule } from '@nestjs/testing';
import { assignStages, CampaignService, withRolloutSettings } from './campaign.service';
import { FirmwareService } from './firmware.service';
import { DeviceRegistryService } from './device-registry.service';
import { MqttPublisherService } from './mqtt-publisher.service';
import { CampaignRepositoryService } from './campaign.repository';
import { AuditService } from './audit.service';
import { requestContext } from '@device-management-platform/auth';
import { CampaignDeviceStatus, CampaignStatus } from '@device-management-platform/firmware-domain';

describe('CampaignService', () => {
  let service: CampaignService;
  let auditService: AuditService;
  let firmwareService: {
    getFirmware: jest.Mock;
    getDownloadUrl: jest.Mock;
    getFirmwareHistory: jest.Mock;
  };
  let deviceRegistryService: { searchDevices: jest.Mock };
  let mqttPublisher: { publishCommand: jest.Mock; setAcknowledgementCallback: jest.Mock };
  let repository: { findAll: jest.Mock };

  beforeEach(async () => {
    firmwareService = {
      getFirmware: jest.fn(),
      getDownloadUrl: jest.fn(),
      getFirmwareHistory: jest.fn().mockResolvedValue([]),
    };
    deviceRegistryService = {
      searchDevices: jest.fn(),
    };
    mqttPublisher = {
      publishCommand: jest.fn().mockResolvedValue(undefined),
      setAcknowledgementCallback: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CampaignService,
        AuditService,
        { provide: FirmwareService, useValue: firmwareService },
        { provide: DeviceRegistryService, useValue: deviceRegistryService },
        { provide: MqttPublisherService, useValue: mqttPublisher },
        {
          provide: CampaignRepositoryService,
          useValue: {
            initialize: jest.fn(),
            findAll: jest.fn().mockResolvedValue([]),
            find: jest.fn().mockResolvedValue(null),
            save: jest.fn(),
            delete: jest.fn(),
            // As without a database: no row locks, and this copy always runs the scheduler.
            isEnabled: jest.fn().mockReturnValue(false),
            withLock: jest.fn((_id: string, operation: (stored: undefined) => Promise<unknown>) =>
              operation(undefined),
            ),
            asSchedulerLeader: jest.fn(async (work: () => Promise<void>) => {
              await work();
              return true;
            }),
          },
        },
      ],
    }).compile();

    service = module.get<CampaignService>(CampaignService);
    auditService = module.get<AuditService>(AuditService);
    repository = module.get(CampaignRepositoryService);
  });

  it('publishes a signed OTA command with a firmware download URL', async () => {
    firmwareService.getFirmware.mockResolvedValue({
      id: 'fw-1',
      modelId: 'model-1',
      version: '1.2.3',
      sha256Checksum: 'abc123',
      signatureBase64: 'sig-abc',
      signatureAlgorithm: 'RSA-2048',
      isApproved: true,
    });
    firmwareService.getDownloadUrl.mockResolvedValue({
      url: 'https://signed.example/firmware.bin',
      expiresIn: 3600,
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    });
    deviceRegistryService.searchDevices.mockResolvedValue([
      { id: 'device-1', serialNumber: 'SN-001' },
    ]);

    const campaign = await service.createCampaign({
      name: 'Test campaign',
      firmwareId: 'fw-1',
      targetModelIds: ['model-1'],
      targetRules: [],
      totalDurationSeconds: 3600,
      stages: [
        {
          stageNumber: 1,
          stageName: 'Deploy',
          devicePercentage: 100,
          pauseCondition: 'none',
          waitDurationSeconds: 0,
        },
      ],
    });

    const triggered = await service.triggerCampaign(campaign.id);

    expect(firmwareService.getDownloadUrl).toHaveBeenCalledWith('fw-1', 'system');
    expect(mqttPublisher.publishCommand).toHaveBeenCalledWith(
      'devices/device-1/ota/update',
      expect.objectContaining({
        downloadUrl: 'https://signed.example/firmware.bin',
        sha256Checksum: 'abc123',
      }),
    );
    expect(triggered.status).toBe(CampaignStatus.Active);
    expect(triggered.deviceStatuses.get('device-1')?.status).toBe(CampaignDeviceStatus.Scheduled);
  });

  it('records device acknowledgments and exposes campaign reporting', async () => {
    firmwareService.getFirmware.mockResolvedValue({
      id: 'fw-1',
      modelId: 'model-1',
      version: '1.2.3',
      sha256Checksum: 'abc123',
      signatureBase64: 'sig-abc',
      signatureAlgorithm: 'RSA-2048',
      isApproved: true,
    });
    firmwareService.getDownloadUrl.mockResolvedValue({
      url: 'https://signed.example/firmware.bin',
      expiresIn: 3600,
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    });
    deviceRegistryService.searchDevices.mockResolvedValue([
      { id: 'device-1', serialNumber: 'SN-001' },
    ]);

    const campaign = await service.createCampaign({
      name: 'Reporting campaign',
      firmwareId: 'fw-1',
      targetModelIds: ['model-1'],
      targetRules: [],
      totalDurationSeconds: 3600,
      stages: [
        {
          stageNumber: 1,
          stageName: 'Deploy',
          devicePercentage: 100,
          pauseCondition: 'none',
          waitDurationSeconds: 0,
        },
      ],
    });

    await service.triggerCampaign(campaign.id);
    await service.handleDeviceAcknowledgment(campaign.id, 'device-1', {
      status: CampaignDeviceStatus.Success,
      installedAt: '2024-01-01T00:00:00.000Z',
    });

    const report = await service.getCampaignReport(campaign.id);

    expect(report?.stats.success).toBe(1);
    expect(report?.stats.failed).toBe(0);
    expect(report?.deviceStatuses[0].status).toBe(CampaignDeviceStatus.Success);
  });

  it('republishes failed devices when retried', async () => {
    firmwareService.getFirmware.mockResolvedValue({
      id: 'fw-1',
      modelId: 'model-1',
      version: '1.2.3',
      sha256Checksum: 'abc123',
      signatureBase64: 'sig-abc',
      signatureAlgorithm: 'RSA-2048',
      isApproved: true,
    });
    firmwareService.getDownloadUrl.mockResolvedValue({
      url: 'https://signed.example/firmware.bin',
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    });
    deviceRegistryService.searchDevices.mockResolvedValue([
      { id: 'device-1', serialNumber: 'SN-001' },
    ]);

    const campaign = await service.createCampaign({
      name: 'Retry campaign',
      firmwareId: 'fw-1',
      targetModelIds: ['model-1'],
      targetRules: [],
      totalDurationSeconds: 3600,
      stages: [
        {
          stageNumber: 1,
          stageName: 'Deploy',
          devicePercentage: 100,
          pauseCondition: 'none',
          waitDurationSeconds: 0,
        },
      ],
    });
    await service.triggerCampaign(campaign.id);
    await service.handleDeviceAcknowledgment(campaign.id, 'device-1', {
      status: CampaignDeviceStatus.Failed,
    });

    const result = await service.retryFailedDevices(campaign.id, {
      deviceIds: [],
      resetRetryCounter: true,
    });

    expect(result.retriedDeviceIds).toEqual(['device-1']);
    expect(mqttPublisher.publishCommand).toHaveBeenCalledWith(
      'devices/device-1/ota/update',
      expect.any(Object),
    );
  });

  it('approves pending campaigns and cancels active campaigns', async () => {
    firmwareService.getFirmware.mockResolvedValue({
      id: 'fw-1',
      modelId: 'model-1',
      version: '1.0.0',
    });
    const campaign = await service.createCampaign({
      name: 'Approval campaign',
      firmwareId: 'fw-1',
      targetModelIds: ['model-1'],
      targetRules: [],
      triggerOnApproval: true,
      totalDurationSeconds: 3600,
      stages: [
        {
          stageNumber: 1,
          stageName: 'Stage 1',
          devicePercentage: 100,
          pauseCondition: 'none',
          waitDurationSeconds: 0,
        },
      ],
    });

    const approved = await service.approveCampaign(campaign.id, 'release-manager');
    expect(approved.status).toBe(CampaignStatus.Scheduled);

    const cancelled = await service.cancelCampaign(campaign.id, 'operator', 'Stop rollout');
    expect(cancelled.status).toBe(CampaignStatus.Cancelled);
  });

  describe('audit trail', () => {
    const user = {
      id: 'u-1',
      email: 'release.manager@example.com',
      name: 'Release Manager',
      roles: ['ADMIN'],
      permissions: ['AUDIT_READ'],
    };
    const createSimple = () =>
      service.createCampaign({
        name: 'Audited campaign',
        firmwareId: 'fw-1',
        targetModelIds: ['model-1'],
        targetRules: [],
        triggerOnApproval: true,
        totalDurationSeconds: 3600,
        stages: [
          {
            stageNumber: 1,
            stageName: 'Stage 1',
            devicePercentage: 100,
            pauseCondition: 'none',
            waitDurationSeconds: 0,
          },
        ],
      });

    beforeEach(() => {
      firmwareService.getFirmware.mockResolvedValue({
        id: 'fw-1',
        modelId: 'model-1',
        version: '1.0.0',
        isApproved: true,
      });
    });

    it('records the signed-in user, with approval and cancellation as their own actions', async () => {
      await requestContext.run({ user, ipAddress: '203.0.113.7' }, async () => {
        const campaign = await createSimple();
        await service.approveCampaign(campaign.id);
        await service.cancelCampaign(campaign.id, undefined, 'Stop rollout');
      });
      await new Promise((resolve) => setImmediate(resolve));

      const { items } = await auditService.query({ source: 'campaign' });
      expect(items.map((event) => event.action).sort()).toEqual([
        'APPROVED',
        'CANCELLED',
        'CREATED',
      ]);
      for (const event of items) {
        expect(event.actor).toBe('release.manager@example.com');
        expect(event.actorName).toBe('Release Manager');
        expect(event.ipAddress).toBe('203.0.113.7');
        expect(event.resourceName).toBe('Audited campaign');
      }
      expect(items.find((event) => event.action === 'CANCELLED')?.details).toEqual({
        reason: 'Stop rollout',
      });
    });

    it('records work the service does on its own as "system"', async () => {
      const campaign = await createSimple();
      await new Promise((resolve) => setImmediate(resolve));
      const { items } = await auditService.query({ search: campaign.id });
      expect(items[0].actor).toBe('system');
    });

    it("keeps a deleted campaign's history and records the deletion", async () => {
      const campaign = await createSimple();
      await requestContext.run({ user, ipAddress: null }, () =>
        service.deleteCampaign(campaign.id),
      );
      await new Promise((resolve) => setImmediate(resolve));

      const { items } = await auditService.query({ search: campaign.id });
      expect(items.map((event) => event.action).sort()).toEqual(['CREATED', 'DELETED']);
      expect(items.find((event) => event.action === 'DELETED')?.actor).toBe(user.email);
    });
  });

  it('records verified rollback success from device acknowledgement', async () => {
    firmwareService.getFirmware.mockResolvedValue({
      id: 'fw-2',
      modelId: 'model-1',
      version: '2.0.0',
      sha256Checksum: 'abc123',
      signatureBase64: 'sig',
      signatureAlgorithm: 'RSA-2048',
      isApproved: true,
    });
    firmwareService.getFirmwareHistory = jest.fn().mockResolvedValue([
      {
        id: 'fw-2',
        modelId: 'model-1',
        version: '2.0.0',
        isApproved: true,
        sha256Checksum: 'abc123',
        signatureBase64: 'sig',
        signatureAlgorithm: 'RSA-2048',
      },
      {
        id: 'fw-1',
        modelId: 'model-1',
        version: '1.0.0',
        isApproved: true,
        sha256Checksum: 'old',
        signatureBase64: 'old-sig',
        signatureAlgorithm: 'RSA-2048',
      },
    ]);
    firmwareService.getDownloadUrl.mockResolvedValue({
      url: 'https://signed.example/rollback.bin',
      expiresAt: new Date('2030-01-01T00:00:00.000Z'),
    });
    deviceRegistryService.searchDevices.mockResolvedValue([
      { id: 'device-1', serialNumber: 'SN-001' },
    ]);

    const campaign = await service.createCampaign({
      name: 'Rollback campaign',
      firmwareId: 'fw-2',
      targetModelIds: ['model-1'],
      targetRules: [],
      totalDurationSeconds: 3600,
      stages: [
        {
          stageNumber: 1,
          stageName: 'Deploy',
          devicePercentage: 100,
          pauseCondition: 'none',
          waitDurationSeconds: 0,
        },
      ],
    });
    await service.triggerCampaign(campaign.id);
    await service.handleDeviceAcknowledgment(campaign.id, 'device-1', {
      status: CampaignDeviceStatus.Failed,
    });
    await service.rollbackFailedDevices(campaign.id);
    await service.handleDeviceAcknowledgment(campaign.id, 'device-1', {
      status: CampaignDeviceStatus.Success,
      installedAt: '2024-01-01T00:00:00.000Z',
    });

    const report = await service.getCampaignReport(campaign.id);
    expect(report?.rollbackStats.success).toBe(1);
  });

  describe('staged rollout', () => {
    const firmwareV2 = {
      id: 'fw-2',
      modelId: 'model-1',
      version: '2.0.0',
      sha256Checksum: 'abc',
      signatureBase64: 'sig',
      signatureAlgorithm: 'RSA-2048',
      publicKeyId: 'key-1',
      isApproved: true,
    };
    const devices = Array.from({ length: 10 }, (_, i) => ({
      id: `SN-${String(i + 1).padStart(2, '0')}`,
      serialNumber: `SN-${String(i + 1).padStart(2, '0')}`,
      firmwareVersion: '1.0.0',
    }));

    beforeEach(() => {
      firmwareService.getFirmware.mockImplementation(async (id: string) =>
        id === 'fw-1' ? { ...firmwareV2, id: 'fw-1', version: '1.0.0' } : firmwareV2,
      );
      firmwareService.getDownloadUrl.mockResolvedValue({
        url: 'https://signed.example/fw.bin',
        expiresAt: new Date('2030-01-01T00:00:00.000Z'),
      });
      deviceRegistryService.searchDevices.mockResolvedValue(devices);
    });

    const createStaged = (
      metadata: Record<string, unknown> | undefined = {},
      settings: { pauseOnErrorRate?: number; retryAttempts?: number } = {},
    ) =>
      service.createCampaign({
        ...settings,
        name: 'Staged',
        firmwareId: 'fw-2',
        targetModelIds: ['model-1'],
        targetRules: [],
        totalDurationSeconds: 0,
        metadata,
        stages: [
          {
            stageNumber: 1,
            stageName: 'Pilot',
            devicePercentage: 20,
            pauseCondition: 'manual',
            waitDurationSeconds: 0,
          },
          {
            stageNumber: 2,
            stageName: 'Full',
            devicePercentage: 100,
            pauseCondition: 'none',
            waitDurationSeconds: 0,
          },
        ],
      });

    const published = () =>
      mqttPublisher.publishCommand.mock.calls.map(([topic]) => String(topic).split('/')[1]);

    it('splits devices by cumulative percentage, last stage takes the rest', () => {
      const stages = [
        { id: 'a', devicePercentage: 10 },
        { id: 'b', devicePercentage: 50 },
        { id: 'c', devicePercentage: 60 },
      ] as never[];
      const ids = Array.from({ length: 10 }, (_, i) => `d${i}`);
      const result = assignStages(ids, stages);
      const count = (stage: string) => [...result.values()].filter((s) => s === stage).length;
      expect([count('a'), count('b'), count('c')]).toEqual([1, 4, 5]);
    });

    it('sends the update to the pilot only, then waits at the manual gate', async () => {
      const campaign = await createStaged();
      await service.triggerCampaign(campaign.id);
      expect(published()).toEqual(['SN-01', 'SN-02']);

      for (const id of ['SN-01', 'SN-02']) {
        await service.handleDeviceAcknowledgment(campaign.id, id, {
          status: CampaignDeviceStatus.Success,
        });
      }
      const paused = await service.getCampaign(campaign.id);
      expect(paused?.status).toBe(CampaignStatus.Paused);
      expect(String(paused?.metadata?.pauseReason)).toContain('Click Resume');
      expect(published()).toHaveLength(2);

      await service.resumeCampaign(campaign.id);
      expect(published()).toHaveLength(10);

      for (const device of devices.slice(2)) {
        await service.handleDeviceAcknowledgment(campaign.id, device.id, {
          status: CampaignDeviceStatus.Success,
          firmwareVersion: '2.0.0',
        });
      }
      expect((await service.getCampaign(campaign.id))?.status).toBe(CampaignStatus.Completed);
    });

    it('pauses on the failure threshold and rolls back to the previous approved version', async () => {
      firmwareService.getFirmwareHistory.mockResolvedValue([
        { ...firmwareV2, id: 'fw-3', version: '3.0.0' },
        firmwareV2,
        { ...firmwareV2, id: 'fw-1', version: '1.0.0' },
        { ...firmwareV2, id: 'fw-0', version: '0.9.0' },
      ]);
      const campaign = await createStaged({ pauseOnErrorRate: 50, autoRollback: true });
      await service.triggerCampaign(campaign.id);

      await service.handleDeviceAcknowledgment(campaign.id, 'SN-01', {
        status: CampaignDeviceStatus.Failed,
        errorMessage: 'boot check failed',
      });

      const paused = await service.getCampaign(campaign.id);
      expect(paused?.status).toBe(CampaignStatus.Paused);
      expect(String(paused?.metadata?.pauseReason)).toContain('Paused automatically');
      // Rollback goes to 1.0.0: the newest approved version older than 2.0.0.
      expect(mqttPublisher.publishCommand).toHaveBeenLastCalledWith(
        'devices/SN-01/ota/update',
        expect.objectContaining({ rollback: true, firmwareId: 'fw-1' }),
      );
      // The later stage was never started.
      expect(published()).not.toContain('SN-03');

      await service.handleDeviceAcknowledgment(campaign.id, 'SN-01', {
        status: CampaignDeviceStatus.Success,
        firmwareVersion: '1.0.0',
      });
      // SN-02 was already installing when the campaign paused; its late failure is rolled back too.
      await service.handleDeviceAcknowledgment(campaign.id, 'SN-02', {
        status: CampaignDeviceStatus.Failed,
      });
      expect(mqttPublisher.publishCommand).toHaveBeenLastCalledWith(
        'devices/SN-02/ota/update',
        expect.objectContaining({ rollback: true, firmwareId: 'fw-1' }),
      );

      const report = await service.getCampaignReport(campaign.id);
      expect(report?.rollbackStats.success).toBe(1);
      expect(report?.deviceStatuses.find((d) => d.deviceId === 'SN-01')?.status).toBe(
        CampaignDeviceStatus.Failed,
      );
    });

    it('pauses on a threshold given at the top level of the request, as documented', async () => {
      const campaign = await createStaged(undefined, { pauseOnErrorRate: 50 });
      expect(campaign.metadata?.pauseOnErrorRate).toBe(50);
      await service.triggerCampaign(campaign.id);

      await service.handleDeviceAcknowledgment(campaign.id, 'SN-01', {
        status: CampaignDeviceStatus.Failed,
      });

      const paused = await service.getCampaign(campaign.id);
      expect(paused?.status).toBe(CampaignStatus.Paused);
      expect(String(paused?.metadata?.pauseReason)).toContain('Paused automatically');
    });

    describe('automatic pause reason', () => {
      const failedCount = async (id: string) => {
        const report = await service.getCampaignReport(id);
        return (report?.stats.failed ?? 0) + (report?.stats.permanentlyFailed ?? 0);
      };

      it('states the trigger, and nothing more while the counts are unchanged', async () => {
        const campaign = await createStaged({ pauseOnErrorRate: 50 });
        await service.triggerCampaign(campaign.id);
        await service.handleDeviceAcknowledgment(campaign.id, 'SN-01', {
          status: CampaignDeviceStatus.Failed,
        });

        const report = await service.getCampaignReport(campaign.id);
        expect(report?.pauseReason).toBe(
          'Paused automatically: 1 of 2 devices sent the update had failed (50%), ' +
            'reaching the 50% threshold.',
        );
      });

      it('keeps the reason in step with failures reported after the pause', async () => {
        const campaign = await createStaged({ pauseOnErrorRate: 50 });
        await service.triggerCampaign(campaign.id);
        await service.handleDeviceAcknowledgment(campaign.id, 'SN-01', {
          status: CampaignDeviceStatus.Failed,
        });
        // SN-02 was already installing when the campaign paused.
        await service.handleDeviceAcknowledgment(campaign.id, 'SN-02', {
          status: CampaignDeviceStatus.Failed,
        });

        const report = await service.getCampaignReport(campaign.id);
        expect(await failedCount(campaign.id)).toBe(2);
        expect(report?.pauseReason).toContain('1 of 2 devices sent the update had failed (50%)');
        expect(report?.pauseReason).toContain('Since then, 2 of 2 have failed (100%).');
        // The campaign list shows the same text.
        const listed = (await service.listCampaigns()).find((c) => c.id === campaign.id);
        expect(listed?.metadata?.pauseReason).toBe(report?.pauseReason);
      });

      it('updates the reason when failed devices are retried while paused', async () => {
        const campaign = await createStaged({ pauseOnErrorRate: 50, retryAttempts: 3 });
        await service.triggerCampaign(campaign.id);
        for (const id of ['SN-01', 'SN-02']) {
          await service.handleDeviceAcknowledgment(campaign.id, id, {
            status: CampaignDeviceStatus.Failed,
          });
        }

        await service.retryFailedDevices(campaign.id, { deviceIds: [] });

        const report = await service.getCampaignReport(campaign.id);
        expect(await failedCount(campaign.id)).toBe(0);
        expect(report?.pauseReason).toContain('Since then, 0 of 2 have failed (0%).');
      });

      it('clears the trigger on resume and on a manual pause', async () => {
        const campaign = await createStaged({ pauseOnErrorRate: 50 });
        await service.triggerCampaign(campaign.id);
        await service.handleDeviceAcknowledgment(campaign.id, 'SN-01', {
          status: CampaignDeviceStatus.Failed,
        });

        await service.resumeCampaign(campaign.id);
        await service.pauseCampaign(campaign.id);
        await service.handleDeviceAcknowledgment(campaign.id, 'SN-02', {
          status: CampaignDeviceStatus.Failed,
        });

        const report = await service.getCampaignReport(campaign.id);
        expect(report?.pauseReason).toBe('Paused by an operator');
      });

      it('rebuilds a reason saved in the old format from the stored device results', async () => {
        const statuses = Object.fromEntries(
          Array.from({ length: 11 }, (_, i) => [
            `SN-${i}`,
            {
              deviceId: `SN-${i}`,
              campaignId: 'old',
              currentStageId: 'stage-1',
              status: i === 0 ? CampaignDeviceStatus.Scheduled : CampaignDeviceStatus.Failed,
              retryCount: 1,
              stageAttempts: 1,
              lastUpdated: '2026-12-07T21:29:00.000Z',
            },
          ]),
        );
        repository.findAll.mockResolvedValue([
          {
            id: 'old',
            name: 'CMP3',
            status: CampaignStatus.Paused,
            stages: [],
            targetRules: [],
            totalDevices: 11,
            deviceStatuses: statuses,
            auditEntries: [],
            metadata: {
              pauseOnErrorRate: 10,
              pauseReason:
                'Paused automatically: 2 of 11 updated devices failed (18%), threshold is 10%',
            },
          },
        ]);

        await service.onModuleInit();
        service.onModuleDestroy();

        const report = await service.getCampaignReport('old');
        expect(report?.pauseReason).toBe(
          'Paused automatically: 2 of 11 devices sent the update had failed (18%), ' +
            'reaching the 10% threshold. Since then, 10 of 11 have failed (91%).',
        );
      });
    });
  });

  describe('withRolloutSettings', () => {
    const base = { name: 'c', firmwareId: 'fw', targetModelIds: [], targetRules: [], stages: [] };
    const create = (extra: Record<string, unknown>) =>
      withRolloutSettings({ ...base, totalDurationSeconds: 0, ...extra });

    it('copies top-level settings into metadata, alongside the metadata given', () => {
      expect(
        create({ pauseOnErrorRate: 20, retryAttempts: 2, metadata: { autoRollback: true } }),
      ).toEqual({ pauseOnErrorRate: 20, retryAttempts: 2, autoRollback: true });
    });

    it('accepts the same value given both ways', () => {
      expect(create({ pauseOnErrorRate: 20, metadata: { pauseOnErrorRate: 20 } })).toEqual({
        pauseOnErrorRate: 20,
      });
    });

    it('refuses different values given both ways', () => {
      expect(() => create({ pauseOnErrorRate: 20, metadata: { pauseOnErrorRate: 30 } })).toThrow(
        'given twice',
      );
    });

    it('refuses an error rate outside 0 to 100, or one sent as text', () => {
      expect(() => create({ pauseOnErrorRate: 120 })).toThrow('from 0 (off) to 100');
      expect(() => create({ metadata: { pauseOnErrorRate: '10' } })).toThrow('from 0 (off) to 100');
      expect(() => create({ retryAttempts: 1.5 })).toThrow('whole number');
    });

    it('keeps the current metadata on an update that changes only a top-level setting', () => {
      expect(
        withRolloutSettings({ pauseOnErrorRate: 5 }, { autoRollback: true, pauseReason: 'x' }),
      ).toEqual({ autoRollback: true, pauseReason: 'x', pauseOnErrorRate: 5 });
    });

    it('leaves metadata out when the request has no settings at all', () => {
      expect(create({})).toBeUndefined();
    });
  });
});
