import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  CampaignStatus,
  CampaignStage,
  CampaignTargetRule,
  CreateCampaignRequest,
  RetryDevicesRequest,
  SemanticVersion,
  UpdateCampaignRequest,
  CampaignDeviceStatus,
} from '@device-management-platform/firmware-domain';
import { FirmwareService } from './firmware.service';
import { DeviceRegistryService } from './device-registry.service';
import { MqttPublisherService } from './mqtt-publisher.service';
import { CampaignRepositoryService } from './campaign.repository';
import { countCampaignsFrom, otaDeviceResults } from './ota-metrics';
import { AuditService } from './audit.service';
import { currentActor } from '@device-management-platform/auth';
import { LiveEvent, LiveFeed, LiveFeeds } from '@device-management-platform/shared-utils';
import { Observable } from 'rxjs';

const LIVE_UPDATE_INTERVAL_MS = Number(process.env.LIVE_UPDATE_INTERVAL_MS ?? 2_000);

interface DeviceStatus {
  deviceId: string;
  status: CampaignDeviceStatus;
  currentStageId: string;
  stageAttempts: number;
  retryCount: number;
  previousFirmwareId?: string;
  previousFirmwareVersion?: string;
  /** Firmware version the device reports now, as far as this campaign knows. */
  firmwareVersion?: string;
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
    | 'APPROVED'
    | 'STARTED'
    | 'STAGE_STARTED'
    | 'STAGE_COMPLETED'
    | 'PAUSED'
    | 'RESUMED'
    | 'COMPLETED'
    | 'CANCELLED'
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
  /** Index of the stage waiting for an operator to click Resume (manual stage gate). */
  awaitingStageIndex?: number;
}

const DONE_STATUSES = new Set<CampaignDeviceStatus>([
  CampaignDeviceStatus.Success,
  CampaignDeviceStatus.Failed,
  CampaignDeviceStatus.PermanentlyFailed,
  CampaignDeviceStatus.Excluded,
]);

const FAILED_STATUSES = new Set<CampaignDeviceStatus>([
  CampaignDeviceStatus.Failed,
  CampaignDeviceStatus.PermanentlyFailed,
]);

/** A device's report on its update (or rollback), received over MQTT or HTTP. */
interface DeviceAcknowledgment {
  status: CampaignDeviceStatus;
  currentStageId?: string;
  downloadedAt?: string;
  installedAt?: string;
  errorMessage?: string;
  firmwareVersion?: string;
}

/** What made a campaign pause itself: the failure counts at that moment and the threshold. */
interface AutoPauseTrigger {
  failed: number;
  dispatched: number;
  threshold: number;
}

/** Pause reasons written before the trigger was stored (read back to rebuild the text). */
const LEGACY_AUTO_PAUSE =
  /^Paused automatically: (\d+) of (\d+) updated devices failed \(\d+%\), threshold is ([\d.]+)%(?:\. Automatic rollback not possible: (.*))?$/;

const percent = (part: number, whole: number) =>
  whole > 0 ? ((part / whole) * 100).toFixed(0) : '0';

@Injectable()
export class CampaignService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CampaignService.name);
  /**
   * Campaigns as last read from the database (or the only copy, without one). Every change
   * re-reads its campaign under a row lock first; see withCampaignLock.
   */
  private readonly campaigns = new Map<string, StoredCampaign>();
  /** Campaigns this copy is changing right now, with the nesting depth. */
  private readonly lockedHere = new Map<string, number>();
  private scheduler: NodeJS.Timeout | null = null;
  /** Pushed to open campaign pages when they change (any copy may have changed them). */
  private readonly listFeed = new LiveFeed(() => this.listCampaigns(), {
    intervalMs: LIVE_UPDATE_INTERVAL_MS,
  });
  private readonly detailFeeds = new LiveFeeds(
    async (id) => ({
      campaign: (await this.getCampaign(id)) ?? null,
      report: await this.getCampaignReport(id),
    }),
    { intervalMs: LIVE_UPDATE_INTERVAL_MS },
  );

  constructor(
    private readonly firmwareService: FirmwareService,
    private readonly deviceRegistryService: DeviceRegistryService,
    private readonly mqttPublisher: MqttPublisherService,
    private readonly campaignRepositoryService: CampaignRepositoryService,
    private readonly auditService: AuditService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.mqttPublisher.setAcknowledgementCallback(async (campaignId, deviceId, payload) => {
      await this.handleDeviceAcknowledgment(campaignId, deviceId, {
        status: String(payload.status) as CampaignDeviceStatus,
        currentStageId: payload.currentStageId ? String(payload.currentStageId) : undefined,
        downloadedAt: payload.downloadedAt ? String(payload.downloadedAt) : undefined,
        installedAt: payload.installedAt ? String(payload.installedAt) : undefined,
        errorMessage: payload.errorMessage ? String(payload.errorMessage) : undefined,
        firmwareVersion: payload.firmwareVersion ? String(payload.firmwareVersion) : undefined,
      });
    });
    await this.campaignRepositoryService.initialize();
    await this.loadAllCampaigns();
    countCampaignsFrom(() => Array.from(this.campaigns.values(), (campaign) => campaign.status));
    this.scheduler = setInterval(() => void this.scheduleCampaigns(), 30_000);
  }

  onModuleDestroy(): void {
    if (this.scheduler) clearInterval(this.scheduler);
  }

  private async loadAllCampaigns(): Promise<void> {
    const campaigns = await this.campaignRepositoryService.findAll();
    for (const campaign of campaigns) this.cache(campaign);
    this.logger.log(`Loaded ${campaigns.length} campaigns from the database`);
  }

  /** Keeps the stored copy of a campaign in memory, in its working shape. */
  private cache(stored: Record<string, unknown>): StoredCampaign {
    const campaign = stored as unknown as StoredCampaign;
    const working: StoredCampaign = {
      ...campaign,
      deviceStatuses: new Map<string, DeviceStatus>(
        Object.entries((campaign.deviceStatuses as unknown as Record<string, DeviceStatus>) ?? {}),
      ),
      auditEntries: campaign.auditEntries ?? [],
    };
    this.refreshAutoPauseReason(working);
    this.campaigns.set(working.id, working);
    return working;
  }

  /**
   * Runs a change to a campaign. With a database, the campaign's row stays locked until the
   * change is saved, and the change starts from the stored campaign, so several copies of
   * firmware-api can serve the same campaigns. Nested calls (an acknowledgement that pauses and
   * rolls back) share the lock.
   */
  private async withCampaignLock<T>(id: string, change: () => Promise<T>): Promise<T> {
    return this.campaignRepositoryService.withLock(id, async (stored) => {
      if (stored) this.cache(stored);
      else if (stored === null) this.campaigns.delete(id);
      this.lockedHere.set(id, (this.lockedHere.get(id) ?? 0) + 1);
      try {
        return await change();
      } finally {
        const count = (this.lockedHere.get(id) ?? 1) - 1;
        if (count > 0) this.lockedHere.set(id, count);
        else this.lockedHere.delete(id);
      }
    });
  }

  /** Reads the campaign again, unless a change to it is under way here (that copy is newest). */
  private async refreshCampaign(id: string): Promise<void> {
    if (!this.campaignRepositoryService.isEnabled() || this.lockedHere.has(id)) return;
    const stored = await this.campaignRepositoryService.find(id);
    if (stored) this.cache(stored);
    else this.campaigns.delete(id);
  }

  private async refreshAllCampaigns(): Promise<void> {
    if (!this.campaignRepositoryService.isEnabled()) return;
    const stored = await this.campaignRepositoryService.findAll();
    const ids = new Set<string>();
    for (const campaign of stored) {
      const id = String(campaign.id);
      ids.add(id);
      if (!this.lockedHere.has(id)) this.cache(campaign);
    }
    for (const id of Array.from(this.campaigns.keys())) {
      if (!ids.has(id) && !this.lockedHere.has(id)) this.campaigns.delete(id);
    }
  }

  private async persistCampaign(campaign: StoredCampaign): Promise<void> {
    await this.campaignRepositoryService.save({
      ...campaign,
      deviceStatuses: Object.fromEntries(campaign.deviceStatuses),
    });
  }

  private audit(
    campaign: StoredCampaign,
    eventType: CampaignAuditEntry['eventType'],
    details: Record<string, unknown>,
    actor: string = currentActor(),
  ): void {
    const entry = {
      id: randomUUID(),
      campaignId: campaign.id,
      eventType,
      actor,
      timestamp: new Date().toISOString(),
      details,
    };
    campaign.auditEntries.push(entry);
    // Also into the platform audit trail, which outlives the campaign.
    this.auditService.recordInBackground({
      id: entry.id,
      occurredAt: entry.timestamp,
      actor,
      source: 'campaign',
      action: eventType,
      resourceType: 'campaign',
      resourceId: campaign.id,
      resourceName: campaign.name,
      details,
    });
  }

  async createCampaign(request: CreateCampaignRequest): Promise<StoredCampaign> {
    const metadata = withRolloutSettings(request);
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
      metadata,
      deviceStatuses: new Map(),
      auditEntries: [],
      totalDevices: 0,
    };
    this.audit(campaign, 'CREATED', { firmwareId: firmware.id, version: firmware.version });

    this.campaigns.set(campaign.id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }

  async updateCampaign(id: string, request: UpdateCampaignRequest): Promise<StoredCampaign> {
    return this.withCampaignLock(id, () => this.updateCampaignNow(id, request));
  }

  private async updateCampaignNow(
    id: string,
    request: UpdateCampaignRequest,
  ): Promise<StoredCampaign> {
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
    campaign.metadata = withRolloutSettings(request, campaign.metadata);
    if (request.scheduleAt) {
      campaign.status = CampaignStatus.Scheduled;
    }
    campaign.updatedAt = new Date().toISOString();

    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }

  async getCampaign(id: string): Promise<StoredCampaign | undefined> {
    await this.refreshCampaign(id);
    return this.campaigns.get(id);
  }

  async listCampaigns(): Promise<StoredCampaign[]> {
    await this.refreshAllCampaigns();
    return Array.from(this.campaigns.values());
  }

  /** Server-sent events: the campaign list, each time it changes. */
  campaignsStream(): Observable<LiveEvent> {
    return this.listFeed.stream();
  }

  /** Server-sent events: `{ campaign, report }`, each time either changes; campaign null if gone. */
  campaignStream(id: string): Observable<LiveEvent> {
    return this.detailFeeds.stream(id);
  }

  async deleteCampaign(id: string): Promise<void> {
    return this.withCampaignLock(id, () => this.deleteCampaignNow(id));
  }

  private async deleteCampaignNow(id: string): Promise<void> {
    const campaign = this.campaigns.get(id);
    this.campaigns.delete(id);
    await this.campaignRepositoryService.delete(id);
    if (campaign) {
      await this.auditService.record({
        source: 'campaign',
        action: 'DELETED',
        resourceType: 'campaign',
        resourceId: id,
        resourceName: campaign.name,
        details: { status: campaign.status, firmwareId: campaign.firmwareId },
      });
    }
  }

  async pauseCampaign(id: string): Promise<StoredCampaign> {
    return this.withCampaignLock(id, () => this.pauseCampaignNow(id));
  }

  private async pauseCampaignNow(id: string): Promise<StoredCampaign> {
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
    campaign.updatedAt = campaign.pausedAt;
    campaign.metadata = {
      ...campaign.metadata,
      pauseReason: 'Paused by an operator',
      autoPause: null,
      autoRollbackError: null,
    };
    this.audit(campaign, 'PAUSED', { manual: true });
    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }

  /**
   * Resume a paused campaign. If it was waiting at a manual stage gate, the next stage starts now.
   */
  async resumeCampaign(id: string): Promise<StoredCampaign> {
    return this.withCampaignLock(id, () => this.resumeCampaignNow(id));
  }

  private async resumeCampaignNow(id: string): Promise<StoredCampaign> {
    const campaign = this.campaigns.get(id);
    if (!campaign) {
      throw new Error(`Campaign not found: ${id}`);
    }
    if (campaign.status !== CampaignStatus.Paused) {
      throw new Error(`Campaign is not paused: ${campaign.status}`);
    }
    campaign.status = CampaignStatus.Active;
    campaign.updatedAt = new Date().toISOString();
    campaign.metadata = {
      ...campaign.metadata,
      pauseReason: null,
      autoPause: null,
      autoRollbackError: null,
      autoRollbackTriggered: false,
    };
    this.audit(campaign, 'RESUMED', {});

    if (campaign.awaitingStageIndex !== undefined) {
      const nextIndex = campaign.awaitingStageIndex;
      campaign.awaitingStageIndex = undefined;
      await this.startStage(campaign, nextIndex);
    } else {
      await this.checkStageProgression(campaign);
      this.checkCampaignCompletion(campaign);
    }

    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }

  /**
   * Start the rollout: find matching devices, split them across the stages and send the update to
   * the first stage only. Later stages start as earlier ones finish.
   */
  async triggerCampaign(id: string): Promise<StoredCampaign> {
    return this.withCampaignLock(id, () => this.triggerCampaignNow(id));
  }

  private async triggerCampaignNow(id: string): Promise<StoredCampaign> {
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

    const matchingDevices = await this.deviceRegistryService.searchDevices(campaign.targetRules);
    const deviceIds = matchingDevices
      .map((device) => String(device.id ?? device.serialNumber ?? ''))
      .filter(Boolean)
      .sort();
    const versions = new Map(
      matchingDevices.map((device) => [
        String(device.id ?? device.serialNumber ?? ''),
        String(device.firmwareVersion ?? device.version ?? ''),
      ]),
    );

    if (campaign.stages.length === 0) {
      campaign.stages = [
        {
          id: randomUUID(),
          stageNumber: 1,
          stageName: 'All devices',
          devicePercentage: 100,
          pauseCondition: 'none',
          waitDurationSeconds: 0,
        },
      ];
    }

    const stageForDevice = assignStages(deviceIds, campaign.stages);
    for (const deviceId of deviceIds) {
      campaign.deviceStatuses.set(deviceId, {
        deviceId,
        status: CampaignDeviceStatus.Pending,
        currentStageId: stageForDevice.get(deviceId) ?? campaign.stages[0].id,
        stageAttempts: 0,
        retryCount: 0,
        previousFirmwareVersion: versions.get(deviceId),
        firmwareVersion: versions.get(deviceId),
        lastUpdated: new Date().toISOString(),
      });
    }

    campaign.totalDevices = deviceIds.length;
    campaign.status = CampaignStatus.Active;
    campaign.updatedAt = new Date().toISOString();
    this.audit(campaign, 'STARTED', { targetDevices: deviceIds.length });
    this.logger.log(`Campaign ${id} targets ${campaign.totalDevices} devices`);

    await this.startStage(campaign, 0);

    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }

  private async startStage(campaign: StoredCampaign, index: number): Promise<void> {
    const stage = campaign.stages[index];
    if (!stage) return;
    stage.startedAt = new Date();
    const deviceIds = Array.from(campaign.deviceStatuses.values())
      .filter((status) => status.currentStageId === stage.id)
      .map((status) => status.deviceId);
    this.audit(campaign, 'STAGE_STARTED', {
      stage: stage.stageName,
      stageNumber: stage.stageNumber,
      devices: deviceIds.length,
    });
    this.logger.log(
      `Campaign ${campaign.id}: stage "${stage.stageName}" started with ${deviceIds.length} devices`,
    );
    await this.dispatchUpdate(campaign, deviceIds);
    // A stage with no devices is finished as soon as it starts.
    if (deviceIds.length === 0) await this.checkStageProgression(campaign);
  }

  private async buildOtaCommand(
    campaign: StoredCampaign,
    firmwareId: string,
    extra: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const firmware = await this.firmwareService.getFirmware(firmwareId);
    const downloadUrl = await this.firmwareService.getDownloadUrl(firmwareId, 'system');
    return {
      campaignId: campaign.id,
      firmwareId,
      modelId: firmware.modelId,
      version: firmware.version,
      downloadUrl: downloadUrl.url,
      expiresAt: downloadUrl.expiresAt,
      sha256Checksum: firmware.sha256Checksum,
      signatureAlgorithm: firmware.signatureAlgorithm,
      signature: firmware.signatureBase64,
      publicKeyId: firmware.publicKeyId,
      stages: campaign.stages,
      ...extra,
    };
  }

  /** Send the campaign's firmware to the given devices over MQTT. */
  private async dispatchUpdate(campaign: StoredCampaign, deviceIds: string[]): Promise<void> {
    if (deviceIds.length === 0) return;
    const otaCommand = await this.buildOtaCommand(campaign, campaign.firmwareId);

    for (const deviceId of deviceIds) {
      const status = campaign.deviceStatuses.get(deviceId);
      if (!status) continue;
      status.stageAttempts += 1;
      status.lastUpdated = new Date().toISOString();
      try {
        await this.mqttPublisher.publishCommand(`devices/${deviceId}/ota/update`, otaCommand);
        status.status = CampaignDeviceStatus.Scheduled;
        this.logger.debug(`Published OTA command to device ${deviceId}`);
      } catch (error) {
        this.logger.error(`Failed to publish OTA command to device ${deviceId}: ${error}`);
        status.status = CampaignDeviceStatus.Failed;
        status.errorMessage = `Failed to publish OTA command: ${error}`;
      }
    }
  }

  async retryFailedDevices(
    id: string,
    request: RetryDevicesRequest,
  ): Promise<{ campaignId: string; retriedDeviceIds: string[] }> {
    return this.withCampaignLock(id, () => this.retryFailedDevicesNow(id, request));
  }

  private async retryFailedDevicesNow(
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
    if (requestedIds.length === 0) {
      return { campaignId: id, retriedDeviceIds: [] };
    }

    const otaCommand = await this.buildOtaCommand(campaign, campaign.firmwareId);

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
      status.rollbackStatus = undefined;
      status.errorMessage = undefined;
      status.lastUpdated = new Date().toISOString();

      await this.mqttPublisher.publishCommand(`devices/${deviceId}/ota/update`, otaCommand);
      status.status = CampaignDeviceStatus.Scheduled;
      retriedIds.push(deviceId);
    }

    this.audit(campaign, 'DEVICE_RETRIED', {
      deviceIds: retriedIds,
      resetRetryCounter: request.resetRetryCounter ?? false,
    });
    this.refreshAutoPauseReason(campaign);
    campaign.updatedAt = new Date().toISOString();
    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return { campaignId: id, retriedDeviceIds: retriedIds };
  }

  /** The newest approved version of the same model that is older than the campaign's firmware. */
  private async findPreviousFirmware(campaign: StoredCampaign) {
    const firmware = await this.firmwareService.getFirmware(campaign.firmwareId);
    const history = await this.firmwareService.getFirmwareHistory(firmware.modelId);
    const current = parseVersion(firmware.version);
    const candidates = history.filter((item) => {
      if (item.id === firmware.id || !item.isApproved) return false;
      const version = parseVersion(item.version);
      return !current || !version || current.isGreaterThan(version);
    });
    candidates.sort((a, b) => {
      const left = parseVersion(a.version);
      const right = parseVersion(b.version);
      if (!left || !right) return 0;
      return left.isGreaterThan(right) ? -1 : right.isGreaterThan(left) ? 1 : 0;
    });
    return { firmware, previous: candidates[0] ?? null };
  }

  async rollbackFailedDevices(
    id: string,
    deviceIds?: string[],
  ): Promise<{ campaignId: string; rolledBackDeviceIds: string[] }> {
    return this.withCampaignLock(id, () => this.rollbackFailedDevicesNow(id, deviceIds));
  }

  private async rollbackFailedDevicesNow(
    id: string,
    deviceIds?: string[],
  ): Promise<{ campaignId: string; rolledBackDeviceIds: string[] }> {
    const campaign = this.campaigns.get(id);
    if (!campaign) throw new Error(`Campaign not found: ${id}`);

    const { firmware, previous: previousFirmware } = await this.findPreviousFirmware(campaign);
    if (!previousFirmware) {
      throw new BadRequestException(
        `No earlier approved firmware for model ${firmware.modelId} to roll back to`,
      );
    }

    const targets = deviceIds?.length
      ? deviceIds
      : Array.from(campaign.deviceStatuses.entries())
          .filter(
            ([, status]) =>
              FAILED_STATUSES.has(status.status) && status.rollbackStatus !== 'SUCCESS',
          )
          .map(([deviceId]) => deviceId);

    if (targets.length === 0) {
      this.audit(campaign, 'ROLLBACK_FAILED', { reason: 'No failed devices to roll back' });
      await this.persistCampaign(campaign);
      return { campaignId: id, rolledBackDeviceIds: [] };
    }

    const rollbackPayload = await this.buildOtaCommand(campaign, previousFirmware.id, {
      rollback: true,
    });

    const rolledBackDeviceIds: string[] = [];
    for (const deviceId of targets) {
      const status = campaign.deviceStatuses.get(deviceId);
      if (!status) continue;
      status.previousFirmwareId = previousFirmware.id;
      status.previousFirmwareVersion = previousFirmware.version;
      status.rollbackRequestedAt = new Date().toISOString();
      status.rollbackStatus = 'PENDING';
      status.lastUpdated = new Date().toISOString();

      await this.mqttPublisher.publishCommand(`devices/${deviceId}/ota/update`, rollbackPayload);
      rolledBackDeviceIds.push(deviceId);
    }

    this.audit(campaign, 'ROLLBACK_STARTED', {
      deviceIds: rolledBackDeviceIds,
      previousFirmwareId: previousFirmware.id,
      previousFirmwareVersion: previousFirmware.version,
    });
    campaign.updatedAt = new Date().toISOString();
    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return { campaignId: id, rolledBackDeviceIds };
  }

  /** Starts campaigns whose time has come. One copy of firmware-api runs it at a time. */
  async scheduleCampaigns(): Promise<void> {
    await this.campaignRepositoryService
      .asSchedulerLeader(() => this.startDueCampaigns())
      .catch((error) => this.logger.error(`Campaign scheduler failed: ${error}`));
  }

  private async startDueCampaigns(): Promise<void> {
    await this.refreshAllCampaigns();
    const now = new Date();
    for (const campaign of Array.from(this.campaigns.values())) {
      if (campaign.status === CampaignStatus.Scheduled && campaign.scheduleAt) {
        const scheduleTime = new Date(campaign.scheduleAt);
        if (scheduleTime <= now) {
          try {
            await this.triggerCampaign(campaign.id);
          } catch (error) {
            this.logger.error(`Failed to start campaign ${campaign.id}: ${error}`);
          }
        }
      }
    }
  }

  async handleDeviceAcknowledgment(
    campaignId: string,
    deviceId: string,
    acknowledgment: DeviceAcknowledgment,
  ): Promise<void> {
    return this.withCampaignLock(campaignId, () =>
      this.handleDeviceAcknowledgmentNow(campaignId, deviceId, acknowledgment),
    );
  }

  private async handleDeviceAcknowledgmentNow(
    campaignId: string,
    deviceId: string,
    acknowledgment: DeviceAcknowledgment,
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

    deviceStatus.lastUpdated = new Date().toISOString();
    otaDeviceResults.inc({
      status: String(acknowledgment.status),
      rollback: String(deviceStatus.rollbackStatus === 'PENDING'),
    });
    this.logger.log(
      `Device ${deviceId} acknowledged campaign ${campaignId} with status ${acknowledgment.status}`,
    );

    // Acknowledgement of a rollback: the update itself stays failed; record the rollback result.
    if (deviceStatus.rollbackStatus === 'PENDING') {
      if (acknowledgment.status === CampaignDeviceStatus.InProgress) {
        await this.persistCampaign(campaign);
        return;
      }
      const succeeded = acknowledgment.status === CampaignDeviceStatus.Success;
      deviceStatus.rollbackCompletedAt = new Date().toISOString();
      deviceStatus.rollbackStatus = succeeded ? 'SUCCESS' : 'FAILED';
      if (succeeded) {
        deviceStatus.firmwareVersion =
          acknowledgment.firmwareVersion ?? deviceStatus.previousFirmwareVersion;
      }
      this.audit(
        campaign,
        succeeded ? 'ROLLBACK_COMPLETED' : 'ROLLBACK_FAILED',
        {
          deviceId,
          previousFirmwareId: deviceStatus.previousFirmwareId,
          previousFirmwareVersion: deviceStatus.previousFirmwareVersion,
          errorMessage: acknowledgment.errorMessage,
        },
        'device',
      );
      await this.persistCampaign(campaign);
      return;
    }

    deviceStatus.status = acknowledgment.status;
    if (acknowledgment.currentStageId) deviceStatus.currentStageId = acknowledgment.currentStageId;
    if (acknowledgment.downloadedAt) deviceStatus.downloadedAt = acknowledgment.downloadedAt;
    if (acknowledgment.installedAt) deviceStatus.installedAt = acknowledgment.installedAt;
    if (acknowledgment.errorMessage) deviceStatus.errorMessage = acknowledgment.errorMessage;
    if (acknowledgment.firmwareVersion) {
      deviceStatus.firmwareVersion = acknowledgment.firmwareVersion;
    }

    // A device that fails after the automatic pause (its install was already under way) is
    // rolled back as well.
    if (
      campaign.metadata?.autoRollbackTriggered === true &&
      FAILED_STATUSES.has(deviceStatus.status)
    ) {
      await this.rollbackFailedDevices(campaign.id, [deviceId]).catch((error) =>
        this.logger.warn(`Automatic rollback of ${deviceId} failed: ${error}`),
      );
    }

    // Safety first: a failing rollout pauses before the next stage can start.
    await this.checkErrorThreshold(campaign);
    await this.checkStageProgression(campaign);
    this.checkCampaignCompletion(campaign);
    // Late results (devices that were already installing when it paused) change the counts.
    this.refreshAutoPauseReason(campaign);
    await this.persistCampaign(campaign);
  }

  private checkCampaignCompletion(campaign: StoredCampaign): void {
    if (campaign.status !== CampaignStatus.Active) return;
    const statuses = Array.from(campaign.deviceStatuses.values());
    const allStagesDone = campaign.stages.every((stage) => stage.completedAt);
    const allDevicesFinal = statuses.every(
      (s) =>
        s.status === CampaignDeviceStatus.Success ||
        s.status === CampaignDeviceStatus.PermanentlyFailed ||
        s.status === CampaignDeviceStatus.Excluded,
    );
    if (!allStagesDone || !allDevicesFinal) return;

    campaign.status = CampaignStatus.Completed;
    campaign.completedAt = new Date().toISOString();
    campaign.updatedAt = campaign.completedAt;
    const succeeded = statuses.filter((s) => s.status === CampaignDeviceStatus.Success).length;
    this.audit(campaign, 'COMPLETED', { succeeded, total: statuses.length });
    this.logger.log(`Campaign ${campaign.id} completed. Success: ${succeeded}/${statuses.length}`);
  }

  /**
   * Pause the rollout when the share of failed devices, among those sent the update so far,
   * reaches the campaign's threshold. Optionally roll the failed devices back.
   */
  private async checkErrorThreshold(campaign: StoredCampaign): Promise<void> {
    if (campaign.status !== CampaignStatus.Active) return;
    const threshold = Number(campaign.metadata?.pauseOnErrorRate);
    if (!Number.isFinite(threshold) || threshold <= 0) return;

    const dispatched = Array.from(campaign.deviceStatuses.values()).filter(
      (status) => status.status !== CampaignDeviceStatus.Pending,
    );
    if (dispatched.length === 0) return;
    const failed = dispatched.filter((status) => FAILED_STATUSES.has(status.status)).length;
    const failureRate = (failed / dispatched.length) * 100;
    if (failureRate < threshold) return;

    campaign.status = CampaignStatus.Paused;
    campaign.pausedAt = new Date().toISOString();
    campaign.updatedAt = campaign.pausedAt;
    const trigger: AutoPauseTrigger = { failed, dispatched: dispatched.length, threshold };
    campaign.metadata = { ...campaign.metadata, autoPause: trigger, autoRollbackError: null };
    this.refreshAutoPauseReason(campaign);
    this.audit(campaign, 'PAUSED', { automatic: true, failureRate, threshold });
    this.logger.warn(`Campaign ${campaign.id} paused: failure rate ${failureRate.toFixed(1)}%`);
    await this.persistCampaign(campaign);

    if (campaign.metadata?.autoRollback === true) {
      campaign.metadata = { ...campaign.metadata, autoRollbackTriggered: true };
      try {
        await this.rollbackFailedDevices(campaign.id);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        campaign.metadata = { ...campaign.metadata, autoRollbackError: reason };
        this.refreshAutoPauseReason(campaign);
        this.logger.warn(`Automatic rollback for campaign ${campaign.id} failed: ${reason}`);
      }
    }
  }

  /**
   * Keep the automatic pause reason in step with the device results. It states what triggered
   * the pause and, once more results arrive (devices already installing, retries), the counts
   * now, so it matches the campaign's progress figures.
   */
  private refreshAutoPauseReason(campaign: StoredCampaign): void {
    if (campaign.status !== CampaignStatus.Paused) return;
    const metadata = campaign.metadata ?? {};
    let trigger = metadata.autoPause as AutoPauseTrigger | null | undefined;
    let rollbackError = metadata.autoRollbackError as string | null | undefined;

    if (!trigger) {
      const legacy = LEGACY_AUTO_PAUSE.exec(String(metadata.pauseReason ?? ''));
      if (!legacy) return;
      trigger = {
        failed: Number(legacy[1]),
        dispatched: Number(legacy[2]),
        threshold: Number(legacy[3]),
      };
      rollbackError = legacy[4] ?? null;
    }

    const dispatched = Array.from(campaign.deviceStatuses.values()).filter(
      (status) => status.status !== CampaignDeviceStatus.Pending,
    );
    const failedNow = dispatched.filter((status) => FAILED_STATUSES.has(status.status)).length;

    let reason =
      `Paused automatically: ${trigger.failed} of ${trigger.dispatched} devices sent the ` +
      `update had failed (${percent(trigger.failed, trigger.dispatched)}%), reaching the ` +
      `${trigger.threshold}% threshold.`;
    if (failedNow !== trigger.failed || dispatched.length !== trigger.dispatched) {
      reason +=
        ` Since then, ${failedNow} of ${dispatched.length} have failed ` +
        `(${percent(failedNow, dispatched.length)}%).`;
    }
    if (rollbackError) reason += ` Automatic rollback not possible: ${rollbackError}`;

    campaign.metadata = {
      ...metadata,
      autoPause: trigger,
      autoRollbackError: rollbackError ?? null,
      pauseReason: reason,
    };
  }

  /**
   * When every device in the running stage has finished, start the next stage, or stop at a
   * manual gate and wait for an operator to click Resume.
   */
  private async checkStageProgression(campaign: StoredCampaign): Promise<void> {
    if (campaign.status !== CampaignStatus.Active) return;

    const index = campaign.stages.findIndex((stage) => stage.startedAt && !stage.completedAt);
    if (index < 0) return;
    const stage = campaign.stages[index];
    const stageDevices = Array.from(campaign.deviceStatuses.values()).filter(
      (status) => status.currentStageId === stage.id,
    );
    if (!stageDevices.every((status) => DONE_STATUSES.has(status.status))) return;

    stage.completedAt = new Date();
    const succeeded = stageDevices.filter(
      (status) => status.status === CampaignDeviceStatus.Success,
    ).length;
    this.audit(campaign, 'STAGE_COMPLETED', {
      stage: stage.stageName,
      stageNumber: stage.stageNumber,
      succeeded,
      devices: stageDevices.length,
    });

    const nextIndex = index + 1;
    const nextStage = campaign.stages[nextIndex];
    if (!nextStage) return;

    if (stage.pauseCondition === 'manual') {
      campaign.status = CampaignStatus.Paused;
      campaign.pausedAt = new Date().toISOString();
      campaign.awaitingStageIndex = nextIndex;
      campaign.metadata = {
        ...campaign.metadata,
        autoPause: null,
        autoRollbackError: null,
        pauseReason:
          `Stage "${stage.stageName}" finished (${succeeded}/${stageDevices.length} updated). ` +
          `Click Resume to start "${nextStage.stageName}".`,
      };
      this.audit(campaign, 'PAUSED', { stageGate: true, nextStage: nextStage.stageName });
      return;
    }

    await this.startStage(campaign, nextIndex);
  }

  async getCampaignReport(id: string) {
    await this.refreshCampaign(id);
    const campaign = this.campaigns.get(id);
    if (!campaign) return null;

    const statuses = Array.from(campaign.deviceStatuses.values());
    const count = (status: CampaignDeviceStatus, list = statuses) =>
      list.filter((s) => s.status === status).length;
    const stats = {
      pending: count(CampaignDeviceStatus.Pending),
      scheduled: count(CampaignDeviceStatus.Scheduled),
      inProgress: count(CampaignDeviceStatus.InProgress),
      success: count(CampaignDeviceStatus.Success),
      failed: count(CampaignDeviceStatus.Failed),
      paused: count(CampaignDeviceStatus.Paused),
      retrying: count(CampaignDeviceStatus.Retrying),
      excluded: count(CampaignDeviceStatus.Excluded),
      permanentlyFailed: count(CampaignDeviceStatus.PermanentlyFailed),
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

    const stageNames = new Map(campaign.stages.map((stage) => [stage.id, stage.stageName]));
    const stages = campaign.stages.map((stage) => {
      const devices = statuses.filter((status) => status.currentStageId === stage.id);
      return {
        stageId: stage.id,
        stageNumber: stage.stageNumber,
        stageName: stage.stageName,
        devicePercentage: stage.devicePercentage,
        pauseCondition: stage.pauseCondition,
        state: stage.completedAt ? 'COMPLETED' : stage.startedAt ? 'IN_PROGRESS' : 'WAITING',
        startedAt: stage.startedAt,
        completedAt: stage.completedAt,
        devices: devices.length,
        success: count(CampaignDeviceStatus.Success, devices),
        failed: devices.filter((s) => FAILED_STATUSES.has(s.status)).length,
      };
    });

    let firmwareLabel: string | undefined;
    try {
      const firmware = await this.firmwareService.getFirmware(campaign.firmwareId);
      firmwareLabel = `${firmware.modelId} v${firmware.version}`;
    } catch {
      firmwareLabel = undefined;
    }

    return {
      campaignId: id,
      name: campaign.name,
      status: campaign.status,
      firmwareLabel,
      pauseReason: (campaign.metadata?.pauseReason as string | null | undefined) ?? null,
      totalDevices: campaign.totalDevices,
      stats,
      stages,
      deviceStatuses: statuses.map((status) => ({
        ...status,
        stageName: stageNames.get(status.currentStageId),
      })),
      successRate,
      failureRate,
      rollbackStats,
      auditEntries: campaign.auditEntries,
    };
  }

  async approveCampaign(id: string, actor?: string): Promise<StoredCampaign> {
    return this.withCampaignLock(id, () => this.approveCampaignNow(id, actor));
  }

  private async approveCampaignNow(id: string, actor?: string): Promise<StoredCampaign> {
    const campaign = this.campaigns.get(id);
    if (!campaign) throw new Error(`Campaign not found: ${id}`);
    if (campaign.status !== CampaignStatus.PendingApproval) {
      throw new Error(`Campaign is not pending approval: ${campaign.status}`);
    }
    campaign.status = CampaignStatus.Scheduled;
    campaign.updatedAt = new Date().toISOString();
    this.audit(campaign, 'APPROVED', {}, actor);
    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }

  async cancelCampaign(id: string, actor?: string, reason?: string): Promise<StoredCampaign> {
    return this.withCampaignLock(id, () => this.cancelCampaignNow(id, actor, reason));
  }

  private async cancelCampaignNow(
    id: string,
    actor?: string,
    reason?: string,
  ): Promise<StoredCampaign> {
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
    this.audit(campaign, 'CANCELLED', { reason: reason ?? null }, actor);
    this.campaigns.set(id, campaign);
    await this.persistCampaign(campaign);
    return campaign;
  }
}

function parseVersion(value: string): SemanticVersion | null {
  try {
    return new SemanticVersion(value);
  } catch {
    return null;
  }
}

/**
 * Split devices across stages. A stage's percentage is cumulative: "Pilot 10%, Early 50%,
 * Full 100%" updates 10% of devices, then up to 50%, then the rest. The last stage always takes
 * whatever is left, and every stage gets at least one device while devices remain.
 */
export function assignStages(deviceIds: string[], stages: CampaignStage[]): Map<string, string> {
  const assignment = new Map<string, string>();
  const total = deviceIds.length;
  let assigned = 0;
  stages.forEach((stage, index) => {
    const isLast = index === stages.length - 1;
    const percentage = Math.min(100, Math.max(0, Number(stage.devicePercentage) || 0));
    let upTo = isLast ? total : Math.ceil((total * percentage) / 100);
    if (!isLast && upTo <= assigned && assigned < total) upTo = assigned + 1;
    upTo = Math.min(total, Math.max(upTo, assigned));
    for (; assigned < upTo; assigned += 1) {
      assignment.set(deviceIds[assigned], stage.id);
    }
  });
  return assignment;
}

/** Rollout settings a request may give at the top level; the engine reads them from metadata. */
const ROLLOUT_SETTINGS = [
  'pauseOnErrorRate',
  'enableAutoRetry',
  'retryAttempts',
  'retryDelaySeconds',
] as const;

/**
 * The campaign metadata for a create or update request: the request's metadata (or, on an
 * update without one, the current metadata) with the top-level rollout settings copied in.
 * A setting given both ways with different values, or out of range, is refused.
 */
export function withRolloutSettings(
  request: CreateCampaignRequest | UpdateCampaignRequest,
  current?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const given = request.metadata;
  const metadata: Record<string, unknown> = { ...(given ?? current ?? {}) };
  for (const key of ROLLOUT_SETTINGS) {
    const value = request[key];
    if (value === undefined) continue;
    if (given?.[key] !== undefined && given[key] !== value) {
      throw new BadRequestException(
        `${key} is given twice with different values (${value} and metadata.${key} ${String(given[key])})`,
      );
    }
    metadata[key] = value;
  }

  // Check only what this request sets, so an update does not trip over older stored values.
  const sent = (key: (typeof ROLLOUT_SETTINGS)[number]) =>
    request[key] !== undefined || given?.[key] !== undefined;
  const rate = metadata['pauseOnErrorRate'];
  if (sent('pauseOnErrorRate') && rate !== null) {
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 100) {
      throw new BadRequestException('pauseOnErrorRate must be a number from 0 (off) to 100');
    }
  }
  const attempts = metadata['retryAttempts'];
  if (sent('retryAttempts') && attempts !== null) {
    if (typeof attempts !== 'number' || !Number.isInteger(attempts) || attempts < 0) {
      throw new BadRequestException('retryAttempts must be a whole number, 0 or more');
    }
  }

  return given === undefined && current === undefined && Object.keys(metadata).length === 0
    ? undefined
    : metadata;
}
