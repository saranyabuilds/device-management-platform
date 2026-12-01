import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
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

  @Post('api/v1/telemetry')
  ingest(
    @Body() body: { deviceId: string; timestamp?: string; payload?: Record<string, unknown> },
  ) {
    return this.telemetryService.ingest({
      deviceId: body.deviceId,
      timestamp: body.timestamp,
      payload: body.payload ?? {},
    });
  }

  @Get('api/v1/telemetry/summary')
  summary() {
    return this.telemetryService.getSummary();
  }

  @Get('api/v1/telemetry/devices/:deviceId')
  history(@Param('deviceId') deviceId: string, @Query('limit') limit = '100') {
    return this.telemetryService.getDeviceHistory(deviceId, Number(limit));
  }

  @Get('health')
  health() {
    return { status: 'ok', service: 'telemetry-api' };
  }
}
