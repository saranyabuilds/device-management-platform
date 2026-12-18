import { Body, Controller, Delete, Get, Param, Post, Put, Sse } from '@nestjs/common';
import {
  CampaignDeviceStatus,
  CreateCampaignRequest,
  RetryDevicesRequest,
  UpdateCampaignRequest,
} from '@device-management-platform/firmware-domain';
import { Permissions, RequirePermission } from '@device-management-platform/auth';
import { CampaignService } from '../services/campaign.service';

/** Reading needs CAMPAIGN_READ, changing CAMPAIGN_WRITE, approving RELEASE_APPROVE. */
@Controller('campaigns')
@RequirePermission(Permissions.CAMPAIGN_WRITE)
export class CampaignController {
  constructor(private readonly campaignService: CampaignService) {}

  @Post()
  async create(@Body() request: CreateCampaignRequest) {
    return this.campaignService.createCampaign(request);
  }

  @Put(':id')
  async update(@Param('id') id: string, @Body() request: UpdateCampaignRequest) {
    return this.campaignService.updateCampaign(id, request);
  }

  @RequirePermission(Permissions.CAMPAIGN_READ)
  @Get()
  async list() {
    return this.campaignService.listCampaigns();
  }

  /** The list pushed as server-sent events whenever it changes. Declared before ':id'. */
  @RequirePermission(Permissions.CAMPAIGN_READ)
  @Sse('stream')
  stream() {
    return this.campaignService.campaignsStream();
  }

  @RequirePermission(Permissions.CAMPAIGN_READ)
  @Get(':id')
  async get(@Param('id') id: string) {
    return this.campaignService.getCampaign(id);
  }

  @Delete(':id')
  async remove(@Param('id') id: string) {
    await this.campaignService.deleteCampaign(id);
  }

  @Post(':id/pause')
  async pause(@Param('id') id: string) {
    return this.campaignService.pauseCampaign(id);
  }

  @Post(':id/resume')
  async resume(@Param('id') id: string) {
    return this.campaignService.resumeCampaign(id);
  }

  @Post(':id/trigger')
  async trigger(@Param('id') id: string) {
    return this.campaignService.triggerCampaign(id);
  }

  @Post(':id/retry')
  async retry(@Param('id') id: string, @Body() request: RetryDevicesRequest) {
    return this.campaignService.retryFailedDevices(id, request ?? { deviceIds: [] });
  }

  @Post(':id/rollback')
  async rollback(@Param('id') id: string, @Body() body: { deviceIds?: string[] }) {
    return this.campaignService.rollbackFailedDevices(id, body?.deviceIds);
  }

  /** The campaign and its report, pushed as server-sent events whenever either changes. */
  @RequirePermission(Permissions.CAMPAIGN_READ)
  @Sse(':id/stream')
  campaignStream(@Param('id') id: string) {
    return this.campaignService.campaignStream(id);
  }

  @RequirePermission(Permissions.CAMPAIGN_READ)
  @Get(':id/audit')
  async getAudit(@Param('id') id: string) {
    const campaign = await this.campaignService.getCampaign(id);
    return campaign?.auditEntries ?? [];
  }

  @RequirePermission(Permissions.CAMPAIGN_READ)
  @Get(':id/report')
  async getReport(@Param('id') id: string) {
    return this.campaignService.getCampaignReport(id);
  }

  @Post(':id/devices/:deviceId/acknowledge')
  async acknowledgeDevice(
    @Param('id') id: string,
    @Param('deviceId') deviceId: string,
    @Body()
    acknowledgment: {
      status: CampaignDeviceStatus;
      currentStageId?: string;
      downloadedAt?: string;
      installedAt?: string;
      errorMessage?: string;
    },
  ) {
    await this.campaignService.handleDeviceAcknowledgment(id, deviceId, acknowledgment);
    return { success: true };
  }

  @RequirePermission(Permissions.RELEASE_APPROVE)
  @Post(':id/approve')
  async approve(@Param('id') id: string) {
    return this.campaignService.approveCampaign(id);
  }

  @Post(':id/cancel')
  async cancel(@Param('id') id: string, @Body() body: { reason?: string }) {
    return this.campaignService.cancelCampaign(id, undefined, body?.reason);
  }
}
