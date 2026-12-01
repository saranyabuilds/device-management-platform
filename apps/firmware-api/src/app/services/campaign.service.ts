import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  CampaignStatus,
  CampaignStage,
  CampaignTargetRule,
  CreateCampaignRequest,
  RetryDevicesRequest,
  UpdateCampaignRequest,
  CampaignDeviceStatus,
} from '@device-management-platform/firmware-domain';
import { FirmwareService } from './firmware.service';
import { DeviceRegistryService } from './device-registry.service';
import { MqttPublisherService } from './mqtt-publisher.service';
import { CampaignRepositoryService } from './campaign.repository';

interface DeviceStatus {
  deviceId: string;
  status: CampaignDeviceStatus;
  currentStageId: string;
  stageAttempts: number;
  retryCount: number;
  previousFirmwareId?: string;
  previousFirmwareVersion?: string;
  rollbackRequestedAt?: string;
  rollbackCompletedAt?: string;
  rollbackStatus?: 'PENDING' | 'SUCCESS' | 'FAILED';
  lastUpdated: string;
  errorMessage?: string;
  downloadedAt?: string;
  installedAt?: string;
}

interface CampaignAuditEntry {
  id: string;
  campaignId: string;
  eventType:
    | 'CREATED'
    | 'STARTED'
    | 'PAUSED'
    | 'RESUMED'
    | 'COMPLETED'
    | 'DEVICE_RETRIED'
    | 'ROLLBACK_STARTED'
    | 'ROLLBACK_COMPLETED'
    | 'ROLLBACK_FAILED';
  actor: string;
  timestamp: string;
  details: Record<string, unknown>;
}

interface StoredCampaign {
  id: string;
  name: string;
  description?: string;
  firmwareId: string;
  targetModelIds: string[];
  targetRules: CampaignTargetRule[];
  stages: CampaignStage[];
  scheduleAt?: string;
  triggerOnApproval: boolean;
  metadata?: Record<string, unknown>;
  status: CampaignStatus;
  createdAt: string;
  updatedAt: string;
  pausedAt?: string;
  completedAt?: string;
  canceledAt?: string;
  deviceStatuses: Map<string, DeviceStatus>;
  auditEntries: CampaignAuditEntry[];
  totalDevices: number;
}

@Injectable()
export class CampaignService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CampaignService.name);
  private readonly campaigns = new Map<string, StoredCampaign>();
  private scheduler: NodeJS.Timeout | null = null;

  constructor(
    private readonly firmwareService: FirmwareService,
    private readonly deviceRegistryService: DeviceRegistryService,
    private readonly mqttPublisher: MqttPublisherService,
    private readonly campaignRepositoryService: CampaignRepositoryService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.mqttPublisher.setAcknowledgementCallback(async (campaignId, deviceId, payload) => {
      await this.handleDeviceAcknowledgment(campaignId, deviceId, {
        status: String(payload.status) as CampaignDeviceStatus,
        currentStageId: payload.currentStageId ? String(payload.currentStageId) : undefined,
        downloadedAt: payload.downloadedAt ? String(payload.downloadedAt) : undefined,
        installedAt: payload.installedAt ? String(payload.installedAt) : undefined,
        errorMessage: payload.errorMessage ? String(payload.errorMessage) : undefined,
      });
    });
    await this.campaignRepositoryService.initialize();
    await this.loadAllCampaigns();
    this.scheduler = setInterval(() => void this.scheduleCampaigns(), 30_000);
  }

  onModuleDestroy(): void {
    if (this.scheduler) clearInterval(this.scheduler);
  }

  private async loadAllCampaigns(): Promise<void> {
    const campaigns = await this.campaignRepositoryService.findAll();
    for (const campaign of campaigns as unknown as StoredCampaign[]) {
      this.campaigns.set(campaign.id, {
        ...campaign,
        deviceStatuses: new Map<string, DeviceStatus>(
          Object.entries(
            (campaign.deviceStatuses as unknown as Record<string, DeviceStatus>) ?? {},
          ),
        ),
        auditEntries: campaign.auditEntries ?? [],
      });
    }
    this.logger.log(`Loaded ${campaigns.length} campaigns from the database`);
  }

  private async persistCampaign(campaign: StoredCampaign): Promise<void> {
    await this.campaignRepositoryService.save({
      ...campaign,
      deviceStatuses: Object.fromEntries(campaign.deviceStatuses),
    });
  }

  async createCampaign(request: CreateCampaignRequest): Promise<StoredCampaign> {
    const firmware = await this.firmwareService.getFirmware(request.firmwareId);
    if (!firmware) {
      throw new Error(`Firmware not found: ${request.firmwareId}`);
    }

    const campaign: StoredCampaign = {
      id: randomUUID(),
      name: request.name,
      description: request.description,
      firmwareId: request.firmwareId,
      targetModelIds: request.targetModelIds,
      targetRules: request.targetRules,
      stages: request.stages.map((stage) => ({
        ...stage,
        id: randomUUID(),
      })),
      scheduleAt: request.scheduleAt,
      triggerOnApproval: request.triggerOnApproval ?? false,
      status: request.triggerOnApproval ? CampaignStatus.PendingApproval : CampaignStatus.Scheduled,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      metadata: request.metadata,
      deviceStatuses: new Map(),
      auditEntries: [],
      totalDevices: 0,
    };

    this.campaigns.set(campaign.id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }

  async updateCampaign(id: string, request: UpdateCampaignRequest): Promise<StoredCampaign> {
    const campaign = this.campaigns.get(id);
    if (!campaign) {
      throw new Error(`Campaign not found: ${id}`);
    }

    if (
      campaign.status === CampaignStatus.Completed ||
      campaign.status === CampaignStatus.Cancelled
    ) {
      throw new Error(`Cannot update campaign in status ${campaign.status}`);
    }

    campaign.description = request.description ?? campaign.description;
    campaign.targetModelIds = request.targetModelIds ?? campaign.targetModelIds;
    campaign.targetRules = request.targetRules ?? campaign.targetRules;
    campaign.stages = request.stages
      ? request.stages.map((stage) => ({
          ...stage,
          id: randomUUID(),
        }))
      : campaign.stages;
    campaign.scheduleAt = request.scheduleAt ?? campaign.scheduleAt;
    campaign.triggerOnApproval = request.triggerOnApproval ?? campaign.triggerOnApproval;
    campaign.metadata = request.metadata ?? campaign.metadata;
    if (request.scheduleAt) {
      campaign.status = CampaignStatus.Scheduled;
    }
    campaign.updatedAt = new Date().toISOString();

    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }

  async getCampaign(id: string): Promise<StoredCampaign | undefined> {
    return this.campaigns.get(id);
  }

  async listCampaigns(): Promise<StoredCampaign[]> {
    return Array.from(this.campaigns.values());
  }

  async deleteCampaign(id: string): Promise<void> {
    this.campaigns.delete(id);
    await this.campaignRepositoryService.delete(id);
  }

  async pauseCampaign(id: string): Promise<StoredCampaign> {
    const campaign = this.campaigns.get(id);
    if (!campaign) {
      throw new Error(`Campaign not found: ${id}`);
    }
    if (
      campaign.status === CampaignStatus.Completed ||
      campaign.status === CampaignStatus.Cancelled
    ) {
      throw new Error(`Cannot pause campaign in status ${campaign.status}`);
    }
    campaign.status = CampaignStatus.Paused;
    campaign.pausedAt = new Date().toISOString();
    campaign.updatedAt = new Date().toISOString();
    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }

  async resumeCampaign(id: string): Promise<StoredCampaign> {
    const campaign = this.campaigns.get(id);
    if (!campaign) {
      throw new Error(`Campaign not found: ${id}`);
    }
    if (campaign.status !== CampaignStatus.Paused) {
      throw new Error(`Campaign is not paused: ${campaign.status}`);
    }
    campaign.status = CampaignStatus.Active;
    campaign.updatedAt = new Date().toISOString();
    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }

  async triggerCampaign(id: string): Promise<StoredCampaign> {
    const campaign = this.campaigns.get(id);
    if (!campaign) {
      throw new Error(`Campaign not found: ${id}`);
    }
    if (
      campaign.status !== CampaignStatus.Scheduled &&
      campaign.status !== CampaignStatus.PendingApproval
    ) {
      throw new Error(
        `Campaign must be scheduled or pending approval to trigger. Current status: ${campaign.status}`,
      );
    }

    // Get devices matching campaign rules
    const matchingDevices = await this.deviceRegistryService.searchDevices(campaign.targetRules);

    // Initialize device statuses
    const firstStageId = campaign.stages.length > 0 ? campaign.stages[0].id : 'stage-0';

    for (const device of matchingDevices) {
      const deviceStatus: DeviceStatus = {
        deviceId: String(device.id ?? device.serialNumber ?? ''),
        status: CampaignDeviceStatus.Scheduled,
        currentStageId: firstStageId,
        stageAttempts: 0,
        retryCount: 0,
        previousFirmwareVersion: String(device.firmwareVersion ?? device.version ?? ''),
        lastUpdated: new Date().toISOString(),
      };
      campaign.deviceStatuses.set(deviceStatus.deviceId, deviceStatus);
    }

    campaign.totalDevices = matchingDevices.length;
    this.logger.log(`Campaign ${id} targets ${campaign.totalDevices} devices`);

    // Publish OTA commands to devices
    const firmware = await this.firmwareService.getFirmware(campaign.firmwareId);
    if (firmware) {
      const downloadUrlResponse = await this.firmwareService.getDownloadUrl(
        campaign.firmwareId,
        'system',
      );
      const otaCommand = {
        campaignId: id,
        firmwareId: campaign.firmwareId,
        modelId: firmware.modelId,
        version: firmware.version,
        downloadUrl: downloadUrlResponse.url,
        expiresAt: downloadUrlResponse.expiresAt,
        sha256Checksum: firmware.sha256Checksum,
        signatureAlgorithm: firmware.signatureAlgorithm,
        signature: firmware.signatureBase64,
        stages: campaign.stages,
      };

      // Publish to MQTT for each device
      for (const device of matchingDevices) {
        const deviceId = String(device.id ?? device.serialNumber ?? '');
        const topic = `devices/${deviceId}/ota/update`;

        try {
          await this.mqttPublisher.publishCommand(topic, otaCommand);
          this.logger.debug(`Published OTA command to device ${deviceId}`);
        } catch (error) {
          this.logger.error(`Failed to publish OTA command to device ${deviceId}: ${error}`);
          const status = campaign.deviceStatuses.get(deviceId);
          if (status) {
            status.status = CampaignDeviceStatus.Failed;
            status.errorMessage = `Failed to publish OTA command: ${error}`;
            status.lastUpdated = new Date().toISOString();
          }
        }
      }
    }

    campaign.status = CampaignStatus.Active;
    campaign.updatedAt = new Date().toISOString();
    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }

  async retryFailedDevices(
    id: string,
    request: RetryDevicesRequest,
  ): Promise<{ campaignId: string; retriedDeviceIds: string[] }> {
    const campaign = this.campaigns.get(id);
    if (!campaign) throw new Error(`Campaign not found: ${id}`);
    if (
      campaign.status === CampaignStatus.Completed ||
      campaign.status === CampaignStatus.Cancelled
    ) {
      throw new Error(`Cannot retry failed devices for campaign in status ${campaign.status}`);
    }

    const failedStatuses = Array.from(campaign.deviceStatuses.entries())
      .filter(([, status]) => status.status === CampaignDeviceStatus.Failed)
      .map(([deviceId]) => deviceId);
    const requestedIds = request.deviceIds?.length ? request.deviceIds : failedStatuses;
    const retriedIds: string[] = [];

    const firmware = await this.firmwareService.getFirmware(campaign.firmwareId);
    const downloadUrl = await this.firmwareService.getDownloadUrl(campaign.firmwareId, 'system');
    const otaCommand = {
      campaignId: id,
      firmwareId: campaign.firmwareId,
      modelId: firmware.modelId,
      version: firmware.version,
      downloadUrl: downloadUrl.url,
      expiresAt: downloadUrl.expiresAt,
      sha256Checksum: firmware.sha256Checksum,
      signatureAlgorithm: firmware.signatureAlgorithm,
      signature: firmware.signatureBase64,
      stages: campaign.stages,
    };

    for (const deviceId of requestedIds) {
      const status = campaign.deviceStatuses.get(deviceId);
      if (!status) continue;
      if (request.resetRetryCounter) status.retryCount = 0;
      if (status.retryCount >= ((campaign.metadata?.retryAttempts as number) ?? 3)) {
        status.status = CampaignDeviceStatus.PermanentlyFailed;
        continue;
      }

      status.retryCount += 1;
      status.stageAttempts += 1;
      status.status = CampaignDeviceStatus.Retrying;
      status.lastUpdated = new Date().toISOString();

      await this.mqttPublisher.publishCommand(`devices/${deviceId}/ota/update`, otaCommand);
      status.status = CampaignDeviceStatus.Scheduled;
      retriedIds.push(deviceId);
    }

    campaign.auditEntries.push({
      id: randomUUID(),
      campaignId: id,
      eventType: 'DEVICE_RETRIED',
      actor: 'system',
      timestamp: new Date().toISOString(),
      details: { deviceIds: retriedIds, resetRetryCounter: request.resetRetryCounter ?? false },
    });
    campaign.updatedAt = new Date().toISOString();
    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return { campaignId: id, retriedDeviceIds: retriedIds };
  }

  async rollbackFailedDevices(
    id: string,
    deviceIds?: string[],
  ): Promise<{ campaignId: string; rolledBackDeviceIds: string[] }> {
    const campaign = this.campaigns.get(id);
    if (!campaign) throw new Error(`Campaign not found: ${id}`);

    const firmware = await this.firmwareService.getFirmware(campaign.firmwareId);
    const history = await this.firmwareService.getFirmwareHistory(firmware.modelId);
    const previousFirmware =
      history.find((item) => item.id !== firmware.id && item.isApproved) ?? null;

    if (!previousFirmware) {
      throw new Error(`No previous approved firmware found for model ${firmware.modelId}`);
    }

    const downloadUrl = await this.firmwareService.getDownloadUrl(previousFirmware.id, 'system');
    const rollbackPayload = {
      campaignId: id,
      rollback: true,
      firmwareId: previousFirmware.id,
      modelId: previousFirmware.modelId,
      version: previousFirmware.version,
      downloadUrl: downloadUrl.url,
      expiresAt: downloadUrl.expiresAt,
      sha256Checksum: previousFirmware.sha256Checksum,
      signatureAlgorithm: previousFirmware.signatureAlgorithm,
      signature: previousFirmware.signatureBase64,
    };

    const targets = deviceIds?.length
      ? deviceIds
      : Array.from(campaign.deviceStatuses.entries())
          .filter(
            ([, status]) =>
              status.status === CampaignDeviceStatus.Failed ||
              status.status === CampaignDeviceStatus.PermanentlyFailed,
          )
          .map(([deviceId]) => deviceId);

    const rolledBackDeviceIds: string[] = [];
    campaign.auditEntries.push({
      id: randomUUID(),
      campaignId: id,
      eventType: 'ROLLBACK_STARTED',
      actor: 'system',
      timestamp: new Date().toISOString(),
      details: {
        rollbackDevicesDelivered: rolledBackDeviceIds,
        previousFirmwareId: previousFirmware.id,
        awaitingAcknowledgement: true,
      },
    });

    for (const deviceId of targets) {
      const status = campaign.deviceStatuses.get(deviceId);
      if (!status) continue;
      status.previousFirmwareId = previousFirmware.id;
      status.previousFirmwareVersion = previousFirmware.version;
      status.rollbackRequestedAt = new Date().toISOString();
      status.rollbackStatus = 'PENDING';
      status.status = CampaignDeviceStatus.Retrying;
      status.errorMessage = 'Rollback requested';
      status.lastUpdated = new Date().toISOString();

      await this.mqttPublisher.publishCommand(`devices/${deviceId}/ota/update`, rollbackPayload);
      rolledBackDeviceIds.push(deviceId);
    }

    campaign.auditEntries.push({
      id: randomUUID(),
      campaignId: id,
      eventType: rolledBackDeviceIds.length ? 'ROLLBACK_COMPLETED' : 'ROLLBACK_FAILED',
      actor: 'system',
      timestamp: new Date().toISOString(),
      details: { rolledBackDeviceIds, previousFirmwareId: previousFirmware.id },
    });
    campaign.updatedAt = new Date().toISOString();
    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return { campaignId: id, rolledBackDeviceIds };
  }

  async scheduleCampaigns(): Promise<void> {
    const now = new Date();
    for (const campaign of this.campaigns.values()) {
      if (campaign.status === CampaignStatus.Scheduled && campaign.scheduleAt) {
        const scheduleTime = new Date(campaign.scheduleAt);
        if (scheduleTime <= now) {
          await this.triggerCampaign(campaign.id);
        }
      }
    }
  }

  async handleDeviceAcknowledgment(
    campaignId: string,
    deviceId: string,
    acknowledgment: {
      status: CampaignDeviceStatus;
      currentStageId?: string;
      downloadedAt?: string;
      installedAt?: string;
      errorMessage?: string;
    },
  ): Promise<void> {
    const campaign = this.campaigns.get(campaignId);
    if (!campaign) {
      this.logger.warn(`Campaign not found for acknowledgment: ${campaignId}`);
      return;
    }

    const deviceStatus = campaign.deviceStatuses.get(deviceId);
    if (!deviceStatus) {
      this.logger.warn(`Device ${deviceId} not found in campaign ${campaignId}`);
      return;
    }

    // Update device status
    deviceStatus.status = acknowledgment.status;
    deviceStatus.lastUpdated = new Date().toISOString();

    if (acknowledgment.currentStageId) {
      deviceStatus.currentStageId = acknowledgment.currentStageId;
    }

    if (acknowledgment.downloadedAt) {
      deviceStatus.downloadedAt = acknowledgment.downloadedAt;
    }

    if (acknowledgment.installedAt) {
      deviceStatus.installedAt = acknowledgment.installedAt;
    }

    if (acknowledgment.errorMessage) {
      deviceStatus.errorMessage = acknowledgment.errorMessage;
    }

    this.logger.log(
      `Device ${deviceId} acknowledged campaign ${campaignId} with status ${acknowledgment.status}`,
    );

    if (deviceStatus.rollbackStatus === 'PENDING') {
      deviceStatus.rollbackCompletedAt = new Date().toISOString();
      deviceStatus.rollbackStatus =
        acknowledgment.status === CampaignDeviceStatus.Success ? 'SUCCESS' : 'FAILED';
      campaign.auditEntries.push({
        id: randomUUID(),
        campaignId,
        eventType:
          deviceStatus.rollbackStatus === 'SUCCESS' ? 'ROLLBACK_COMPLETED' : 'ROLLBACK_FAILED',
        actor: 'device',
        timestamp: deviceStatus.rollbackCompletedAt,
        details: {
          deviceId,
          previousFirmwareId: deviceStatus.previousFirmwareId,
          previousFirmwareVersion: deviceStatus.previousFirmwareVersion,
          errorMessage: acknowledgment.errorMessage,
        },
      });
    }

    // Check if campaign is complete
    await this.checkCampaignCompletion(campaignId);
    await this.checkStageProgression(campaign);
    await this.checkErrorThreshold(campaign);
    await this.persistCampaign(campaign);
  }

  private async checkCampaignCompletion(campaignId: string): Promise<void> {
    const campaign = this.campaigns.get(campaignId);
    if (!campaign) return;

    const statuses = Array.from(campaign.deviceStatuses.values());
    const completed = statuses.filter(
      (s) =>
        s.status === CampaignDeviceStatus.Success ||
        s.status === CampaignDeviceStatus.PermanentlyFailed,
    );

    // Campaign complete when all devices are in terminal state
    if (completed.length === statuses.length && statuses.length > 0) {
      campaign.status = CampaignStatus.Completed;
      campaign.completedAt = new Date().toISOString();
      campaign.updatedAt = new Date().toISOString();
      this.logger.log(
        `Campaign ${campaignId} completed. Success: ${statuses.filter((s) => s.status === CampaignDeviceStatus.Success).length}/${statuses.length}`,
      );
    }
  }

  private async checkErrorThreshold(campaign: StoredCampaign): Promise<void> {
    if (campaign.status !== CampaignStatus.Active) return;
    const threshold = Number(campaign.metadata?.pauseOnErrorRate);
    if (!Number.isFinite(threshold) || threshold <= 0) return;

    const statuses = Array.from(campaign.deviceStatuses.values());
    if (statuses.length === 0) return;
    const failed = statuses.filter(
      (status) =>
        status.status === CampaignDeviceStatus.Failed ||
        status.status === CampaignDeviceStatus.PermanentlyFailed,
    ).length;
    const failureRate = (failed / statuses.length) * 100;

    if (failureRate >= threshold) {
      campaign.status = CampaignStatus.Paused;
      campaign.pausedAt = new Date().toISOString();
      campaign.updatedAt = campaign.pausedAt;
      campaign.metadata = {
        ...campaign.metadata,
        pauseReason: `Error rate ${failureRate.toFixed(1)}% exceeded threshold ${threshold}%`,
      };
      campaign.auditEntries.push({
        id: randomUUID(),
        campaignId: campaign.id,
        eventType: 'PAUSED',
        actor: 'system',
        timestamp: campaign.updatedAt,
        details: { automatic: true, failureRate, threshold },
      });
      await this.persistCampaign(campaign);

      if (campaign.metadata?.autoRollback === true) {
        await this.rollbackFailedDevices(campaign.id);
      }
    }
  }

  private async checkStageProgression(campaign: StoredCampaign): Promise<void> {
    if (campaign.status !== CampaignStatus.Active || campaign.stages.length < 2) return;

    for (let index = 0; index < campaign.stages.length - 1; index += 1) {
      const stage = campaign.stages[index];
      const stageDevices = Array.from(campaign.deviceStatuses.values()).filter(
        (status) => status.currentStageId === stage.id,
      );
      if (stageDevices.length === 0) continue;

      const terminalCount = stageDevices.filter(
        (status) =>
          status.status === CampaignDeviceStatus.Success ||
          status.status === CampaignDeviceStatus.PermanentlyFailed,
      ).length;
      if (terminalCount !== stageDevices.length) continue;

      const nextStage = campaign.stages[index + 1];
      stage.completedAt = stage.completedAt ?? new Date();
      nextStage.startedAt = nextStage.startedAt ?? new Date();
      for (const status of stageDevices) status.currentStageId = nextStage.id;
      campaign.updatedAt = new Date().toISOString();
      await this.persistCampaign(campaign);
      break;
    }
  }

  async getCampaignReport(id: string): Promise<{
    campaignId: string;
    name: string;
    status: CampaignStatus;
    totalDevices: number;
    stats: {
      pending: number;
      scheduled: number;
      inProgress: number;
      success: number;
      failed: number;
      paused: number;
      retrying: number;
      excluded: number;
      permanentlyFailed: number;
    };
    deviceStatuses: Array<{
      deviceId: string;
      status: CampaignDeviceStatus;
      currentStageId: string;
      stageAttempts: number;
      lastUpdated: string;
      downloadedAt?: string;
      installedAt?: string;
      errorMessage?: string;
    }>;
    successRate: number;
    failureRate: number;
    rollbackStats: { pending: number; success: number; failed: number };
  } | null> {
    const campaign = this.campaigns.get(id);
    if (!campaign) return null;

    const statuses = Array.from(campaign.deviceStatuses.values());
    const stats = {
      pending: statuses.filter((s) => s.status === CampaignDeviceStatus.Pending).length,
      scheduled: statuses.filter((s) => s.status === CampaignDeviceStatus.Scheduled).length,
      inProgress: statuses.filter((s) => s.status === CampaignDeviceStatus.InProgress).length,
      success: statuses.filter((s) => s.status === CampaignDeviceStatus.Success).length,
      failed: statuses.filter((s) => s.status === CampaignDeviceStatus.Failed).length,
      paused: statuses.filter((s) => s.status === CampaignDeviceStatus.Paused).length,
      retrying: statuses.filter((s) => s.status === CampaignDeviceStatus.Retrying).length,
      excluded: statuses.filter((s) => s.status === CampaignDeviceStatus.Excluded).length,
      permanentlyFailed: statuses.filter((s) => s.status === CampaignDeviceStatus.PermanentlyFailed)
        .length,
    };

    const rollbackStats = {
      pending: statuses.filter((status) => status.rollbackStatus === 'PENDING').length,
      success: statuses.filter((status) => status.rollbackStatus === 'SUCCESS').length,
      failed: statuses.filter((status) => status.rollbackStatus === 'FAILED').length,
    };

    const successRate =
      campaign.totalDevices > 0 ? (stats.success / campaign.totalDevices) * 100 : 0;
    const failureRate =
      campaign.totalDevices > 0
        ? ((stats.failed + stats.permanentlyFailed) / campaign.totalDevices) * 100
        : 0;

    return {
      campaignId: id,
      name: campaign.name,
      status: campaign.status,
      totalDevices: campaign.totalDevices,
      stats,
      deviceStatuses: statuses,
      successRate,
      failureRate,
      rollbackStats,
    };
  }

  async approveCampaign(id: string, actor = 'system'): Promise<StoredCampaign> {
    const campaign = this.campaigns.get(id);
    if (!campaign) throw new Error(`Campaign not found: ${id}`);
    if (campaign.status !== CampaignStatus.PendingApproval) {
      throw new Error(`Campaign is not pending approval: ${campaign.status}`);
    }
    campaign.status = CampaignStatus.Scheduled;
    campaign.updatedAt = new Date().toISOString();
    campaign.auditEntries.push({
      id: randomUUID(),
      campaignId: id,
      eventType: 'STARTED',
      actor,
      timestamp: campaign.updatedAt,
      details: { approved: true },
    });
    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }

  async cancelCampaign(id: string, actor = 'system', reason?: string): Promise<StoredCampaign> {
    const campaign = this.campaigns.get(id);
    if (!campaign) throw new Error(`Campaign not found: ${id}`);
    if (
      campaign.status === CampaignStatus.Completed ||
      campaign.status === CampaignStatus.Cancelled
    ) {
      throw new Error(`Cannot cancel campaign in status ${campaign.status}`);
    }
    campaign.status = CampaignStatus.Cancelled;
    campaign.canceledAt = new Date().toISOString();
    campaign.updatedAt = campaign.canceledAt;
    campaign.metadata = { ...campaign.metadata, cancellationReason: reason ?? null };
    campaign.auditEntries.push({
      id: randomUUID(),
      campaignId: id,
      eventType: 'PAUSED',
      actor,
      timestamp: campaign.updatedAt,
      details: { cancelled: true, reason: reason ?? null },
    });
    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }
}
