/**
 * This is not a production server yet!
 * This is only a minimal backend to get started.
 */

import './instrumentation';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app/app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const globalPrefix = 'api/v1';
  // /metrics is for Prometheus on the internal network; Caddy does not route it.
  app.setGlobalPrefix(globalPrefix, { exclude: ['health', 'metrics'] });
  const port = process.env.PORT || 3002;
  await app.listen(port);
  Logger.log(`🚀 Application is running on: http://localhost:${port}/${globalPrefix}`);
}

bootstrap();
