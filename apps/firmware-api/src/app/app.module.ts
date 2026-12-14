import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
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
import { AuthContextMiddleware } from './auth/auth-context.middleware';
import { PermissionGuard } from './auth/permission.guard';

@Module({
  imports: [],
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
    PermissionGuard,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // Every route: records who made each request (see AuthContextMiddleware).
    consumer.apply(AuthContextMiddleware).forRoutes('*');
  }
}
