import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { of } from 'rxjs';
import { AccessControlModule, declaredRoutes, signToken } from '@device-management-platform/auth';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { TelemetryService } from './telemetry.service';

const SECRET = 'telemetry-access-spec-secret-32-bytes-min';

/** Every route of telemetry-api and what it needs. A route missing here fails the first test. */
const ROUTES: ReadonlyArray<[string, string, string]> = [
  ['GET', '/health', 'public'],
  ['GET', '/', 'signed-in'],
  ['GET', '/telemetry/summary', 'TELEMETRY_READ'],
  ['GET', '/telemetry/summary/stream', 'TELEMETRY_READ'],
  ['GET', '/telemetry/devices/:deviceId', 'TELEMETRY_READ'],
  ['GET', '/telemetry/devices/:deviceId/hourly', 'TELEMETRY_READ'],
  ['POST', '/telemetry', 'DEVICE_WRITE'],
  ['GET', '/telemetry/alerts', 'TELEMETRY_READ'],
  ['POST', '/telemetry/alerts/:id/acknowledge', 'DEVICE_WRITE'],
  ['POST', '/telemetry/alerts/:id/resolve', 'DEVICE_WRITE'],
];

describe('telemetry-api access control (HTTP)', () => {
  let app: INestApplication;
  let baseUrl: string;
  const previousSecret = process.env.JWT_SECRET;

  const call = (method: string, route: string, permissions?: string[]) =>
    fetch(`${baseUrl}${route.replace(/:[^/]+/g, 'x1')}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(permissions
          ? {
              Authorization: `Bearer ${signToken(
                {
                  iss: 'device-api',
                  sub: 'u-1',
                  permissions,
                  exp: Math.floor(Date.now() / 1000) + 600,
                },
                SECRET,
              )}`,
            }
          : {}),
      },
      body: method === 'POST' ? JSON.stringify({ deviceId: 'd-1' }) : undefined,
    });

  beforeAll(async () => {
    process.env.JWT_SECRET = SECRET;
    const module = await Test.createTestingModule({
      imports: [AccessControlModule],
      controllers: [AppController],
      providers: [
        AppService,
        {
          provide: TelemetryService,
          useValue: {
            ingest: jest.fn(() => ({})),
            getSummary: jest.fn(() => ({})),
            getDeviceHistory: jest.fn(() => []),
            getDeviceHourly: jest.fn(() => []),
            summaryStream: jest.fn(() => of({ data: '{}' })),
            listAlerts: jest.fn(() => []),
            acknowledgeAlert: jest.fn(() => ({ id: 'x1' })),
            resolveAlert: jest.fn(() => ({ id: 'x1' })),
          },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    await app.close();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  it('lists every route the controller declares', () => {
    expect(declaredRoutes([AppController]).sort()).toEqual(
      ROUTES.map(([method, path]) => `${method} ${path}`).sort(),
    );
  });

  it.each(ROUTES)('%s %s needs %s', async (method, path, rule) => {
    const anonymous = await call(method, path);
    if (rule === 'public') {
      expect(anonymous.status).toBe(200);
      return;
    }
    expect(anonymous.status).toBe(401);
    if (rule === 'signed-in') {
      expect((await call(method, path, [])).status).toBe(200);
      return;
    }
    expect((await call(method, path, ['AUDIT_READ'])).status).toBe(403);
    expect((await call(method, path, [rule])).status).toBeLessThan(300);
  });
});
