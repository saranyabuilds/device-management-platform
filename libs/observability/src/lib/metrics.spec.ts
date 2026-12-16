import { Controller, Get, INestApplication, Module, Param } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Public } from '@device-management-platform/auth';
import { MetricsModule, metricsRegistry } from './metrics';
import { startTracing } from './tracing';

@Controller('things')
class ThingsController {
  @Public()
  @Get(':id')
  get(@Param('id') id: string) {
    return { id };
  }
}

@Module({
  imports: [MetricsModule.forApplication('test-service')],
  controllers: [ThingsController],
})
class TestModule {}

describe('MetricsModule', () => {
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [TestModule] }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api/v1', { exclude: ['metrics'] });
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    await app.close();
  });

  it('times requests by route pattern, not by raw path', async () => {
    await fetch(`${baseUrl}/api/v1/things/a-1`);
    await fetch(`${baseUrl}/api/v1/things/b-2`);
    await fetch(`${baseUrl}/api/v1/nowhere`);

    const metrics = await (await fetch(`${baseUrl}/metrics`)).text();
    expect(metrics).toContain(
      'http_server_requests_seconds_count{application="test-service",method="GET",uri="/api/v1/things/:id",status="200",outcome="SUCCESS"} 2',
    );
    expect(metrics).toContain(
      'http_server_requests_seconds_count{application="test-service",method="GET",uri="UNKNOWN",status="404",outcome="CLIENT_ERROR"} 1',
    );
    expect(metrics).not.toContain('a-1');
  });

  it('serves Node.js process metrics labelled with the application', async () => {
    const metrics = await metricsRegistry.metrics();
    expect(metrics).toMatch(/process_cpu_seconds_total\{application="test-service"\}/);
  });

  it('does not count scrapes', async () => {
    const metrics = await (await fetch(`${baseUrl}/metrics`)).text();
    expect(metrics).not.toContain('uri="/metrics"');
  });
});

describe('startTracing', () => {
  it('does nothing when tracing is turned off', () => {
    const previous = process.env['TRACING_ENABLED'];
    process.env['TRACING_ENABLED'] = 'false';
    try {
      expect(startTracing('test-service')).toBeNull();
    } finally {
      if (previous === undefined) delete process.env['TRACING_ENABLED'];
      else process.env['TRACING_ENABLED'] = previous;
    }
  });
});
