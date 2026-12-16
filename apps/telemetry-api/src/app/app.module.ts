import { Module } from '@nestjs/common';
import { AccessControlModule } from '@device-management-platform/auth';
import { MetricsModule } from '@device-management-platform/observability';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { TelemetryService } from './telemetry.service';

@Module({
  // Every route needs a device-api access token unless marked @Public() (see libs/auth).
  imports: [AccessControlModule, MetricsModule.forApplication('telemetry-api')],
  controllers: [AppController],
  providers: [AppService, TelemetryService],
})
export class AppModule {}
