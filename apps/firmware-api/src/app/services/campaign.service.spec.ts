import { Test, TestingModule } from '@nestjs/testing';
import { CampaignService } from './campaign.service';
import { FirmwareService } from './firmware.service';
import { DeviceRegistryService } from './device-registry.service';
import { MqttPublisherService } from './mqtt-publisher.service';
import { CampaignRepositoryService } from './campaign.repository';
import { CampaignDeviceStatus, CampaignStatus } from '@device-management-platform/firmware-domain';

describe('CampaignService', () => {
  let service: CampaignService;
  let firmwareService: {
    getFirmware: jest.Mock;
    getDownloadUrl: jest.Mock;
    getFirmwareHistory: jest.Mock;
  };
  let deviceRegistryService: { searchDevices: jest.Mock };
  let mqttPublisher: { publishCommand: jest.Mock };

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
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CampaignService,
        { provide: FirmwareService, useValue: firmwareService },
        { provide: DeviceRegistryService, useValue: deviceRegistryService },
        { provide: MqttPublisherService, useValue: mqttPublisher },
        {
          provide: CampaignRepositoryService,
          useValue: {
            initialize: jest.fn(),
            findAll: jest.fn().mockResolvedValue([]),
            save: jest.fn(),
            delete: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<CampaignService>(CampaignService);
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
});
