import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { Permissions, Public, RequirePermission } from '@device-management-platform/auth';
import { AppService } from './app.service';
import { TelemetryService } from './telemetry.service';

@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    private readonly telemetryService: TelemetryService,
  ) {}

  @Get()
  getData() {
    return this.appService.getData();
  }

  /** Devices report over MQTT; this HTTP route is for tools and tests, so it needs DEVICE_WRITE. */
  @RequirePermission(Permissions.DEVICE_WRITE)
  @Post('telemetry')
  ingest(
    @Body() body: { deviceId: string; timestamp?: string; payload?: Record<string, unknown> },
  ) {
    return this.telemetryService.ingest({
      deviceId: body.deviceId,
      timestamp: body.timestamp,
      payload: body.payload ?? {},
    });
  }

  @RequirePermission(Permissions.TELEMETRY_READ)
  @Get('telemetry/summary')
  summary() {
    return this.telemetryService.getSummary();
  }

  @RequirePermission(Permissions.TELEMETRY_READ)
  @Get('telemetry/devices/:deviceId')
  history(@Param('deviceId') deviceId: string, @Query('limit') limit = '100') {
    return this.telemetryService.getDeviceHistory(deviceId, Number(limit));
  }

  @Public()
  @Get('health')
  health() {
    return { status: 'ok', service: 'telemetry-api' };
  }
}
