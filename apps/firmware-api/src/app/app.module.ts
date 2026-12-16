import { Module } from '@nestjs/common';
import { AccessControlModule } from '@device-management-platform/auth';
import { MetricsModule } from '@device-management-platform/observability';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { FirmwareController } from './controllers/firmware.controller';
import { CampaignController } from './controllers/campaign.controller';
import { FirmwareService } from './services/firmware.service';
import { CampaignService } from './services/campaign.service';
import { DeviceRegistryService } from './services/device-registry.service';
import { S3Service } from './services/s3.service';
import { CryptoService } from './services/crypto.service';
import { MqttPublisherService } from './services/mqtt-publisher.service';
import { FirmwareRepositoryService } from './services/firmware.repository';
import { CampaignRepositoryService } from './services/campaign.repository';
import { AuditService } from './services/audit.service';
import { AuditController } from './controllers/audit.controller';

@Module({
  // Every route needs a device-api access token unless marked @Public() (see libs/auth).
  imports: [AccessControlModule, MetricsModule.forApplication('firmware-api')],
  controllers: [AppController, FirmwareController, CampaignController, AuditController],
  providers: [
    AppService,
    FirmwareService,
    CampaignService,
    DeviceRegistryService,
    S3Service,
    CryptoService,
    MqttPublisherService,
    FirmwareRepositoryService,
    CampaignRepositoryService,
    AuditService,
  ],
})
export class AppModule {}
