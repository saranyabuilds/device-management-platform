import { Controller, Get } from '@nestjs/common';
import { Public } from '@device-management-platform/auth';
import { AppService } from './app.service';

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  getData() {
    return this.appService.getData();
  }

  @Public()
  @Get('health')
  health() {
    return { status: 'ok', service: 'firmware-api' };
  }
}
