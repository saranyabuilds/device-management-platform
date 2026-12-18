import {
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Sse,
} from '@nestjs/common';
import {
  Permissions,
  Public,
  RequirePermission,
  currentActor,
} from '@device-management-platform/auth';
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

  /** The same summary pushed as server-sent events whenever it changes. */
  @RequirePermission(Permissions.TELEMETRY_READ)
  @Sse('telemetry/summary/stream')
  summaryStream() {
    return this.telemetryService.summaryStream();
  }

  @RequirePermission(Permissions.TELEMETRY_READ)
  @Get('telemetry/devices/:deviceId')
  history(@Param('deviceId') deviceId: string, @Query('limit') limit = '100') {
    return this.telemetryService.getDeviceHistory(deviceId, Number(limit));
  }

  /** Hourly min/avg/max per metric; ?from and ?to are ISO 8601 times (default: last 7 days). */
  @RequirePermission(Permissions.TELEMETRY_READ)
  @Get('telemetry/devices/:deviceId/hourly')
  hourly(
    @Param('deviceId') deviceId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.telemetryService.getDeviceHourly(deviceId, from, to);
  }

  /** ?status=active (default: open or acknowledged), OPEN, ACKNOWLEDGED, RESOLVED or all. */
  @RequirePermission(Permissions.TELEMETRY_READ)
  @Get('telemetry/alerts')
  alerts(
    @Query('status') status?: string,
    @Query('deviceId') deviceId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.telemetryService.listAlerts({
      status,
      deviceId,
      limit: limit ? Number(limit) : undefined,
    });
  }

  /** Someone is dealing with it: the alert stays active but is no longer new. */
  @RequirePermission(Permissions.DEVICE_WRITE)
  @Post('telemetry/alerts/:id/acknowledge')
  @HttpCode(200)
  async acknowledge(@Param('id') id: string, @Body() body: { note?: string } = {}) {
    return found(await this.telemetryService.acknowledgeAlert(id, currentActor(), noteOf(body)));
  }

  /** Closes the alert. If the readings are still past the threshold, a new alert opens. */
  @RequirePermission(Permissions.DEVICE_WRITE)
  @Post('telemetry/alerts/:id/resolve')
  @HttpCode(200)
  async resolve(@Param('id') id: string, @Body() body: { note?: string } = {}) {
    return found(await this.telemetryService.resolveAlert(id, currentActor(), noteOf(body)));
  }

  @Public()
  @Get('health')
  health() {
    return { status: 'ok', service: 'telemetry-api' };
  }
}

function found<T>(alert: T | null): T {
  if (!alert) throw new NotFoundException('Alert not found');
  return alert;
}

function noteOf(body: { note?: unknown } | undefined): string | null {
  const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 1000) : '';
  return note || null;
}
