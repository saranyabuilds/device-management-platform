import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { of } from 'rxjs';
import {
  AccessControlModule,
  declaredRoutes,
  Permission,
  signToken,
} from '@device-management-platform/auth';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { CampaignController } from './controllers/campaign.controller';
import { FirmwareController } from './controllers/firmware.controller';
import { AuditService } from './services/audit.service';
import { CampaignService } from './services/campaign.service';
import { CryptoService } from './services/crypto.service';
import { FirmwareService } from './services/firmware.service';

const SECRET = 'access-spec-test-secret-at-least-32-bytes';

/** A service double whose every method resolves to an empty object (streams: one event). */
function anyService(): unknown {
  return new Proxy(
    {},
    {
      get: (_target, name) =>
        name === 'then' || typeof name === 'symbol'
          ? undefined
          : String(name).endsWith('Stream')
            ? () => of({ data: '{}' })
            : () => Promise.resolve({}),
    },
  );
}

type Rule = Permission | 'public' | 'signed-in';

/** Every route of firmware-api and what it needs. A route missing here fails the first test. */
const ROUTES: ReadonlyArray<[string, string, Rule]> = [
  ['GET', '/health', 'public'],
  ['GET', '/', 'signed-in'],
  ['GET', '/firmware/signing-key/public-keys', 'public'],
  ['POST', '/firmware/upload', 'FIRMWARE_WRITE'],
  ['GET', '/firmware/catalog', 'FIRMWARE_READ'],
  ['GET', '/firmware/signing-key', 'FIRMWARE_READ'],
  ['POST', '/firmware/signing-key/rotate', 'SIGNING_KEY_MANAGE'],
  ['GET', '/firmware/:id', 'FIRMWARE_READ'],
  ['GET', '/firmware/model/:modelId/latest', 'FIRMWARE_READ'],
  ['GET', '/firmware/model/:modelId/history', 'FIRMWARE_READ'],
  ['PATCH', '/firmware/:id/approve', 'RELEASE_APPROVE'],
  ['GET', '/firmware/:id/download-url', 'FIRMWARE_READ'],
  ['GET', '/firmware/:id/verify', 'FIRMWARE_READ'],
  ['DELETE', '/firmware/:id', 'FIRMWARE_WRITE'],
  ['GET', '/firmware/:id/audit-logs', 'FIRMWARE_READ'],
  ['POST', '/campaigns', 'CAMPAIGN_WRITE'],
  ['PUT', '/campaigns/:id', 'CAMPAIGN_WRITE'],
  ['GET', '/campaigns', 'CAMPAIGN_READ'],
  ['GET', '/campaigns/stream', 'CAMPAIGN_READ'],
  ['GET', '/campaigns/:id', 'CAMPAIGN_READ'],
  ['GET', '/campaigns/:id/stream', 'CAMPAIGN_READ'],
  ['DELETE', '/campaigns/:id', 'CAMPAIGN_WRITE'],
  ['POST', '/campaigns/:id/pause', 'CAMPAIGN_WRITE'],
  ['POST', '/campaigns/:id/resume', 'CAMPAIGN_WRITE'],
  ['POST', '/campaigns/:id/trigger', 'CAMPAIGN_WRITE'],
  ['POST', '/campaigns/:id/retry', 'CAMPAIGN_WRITE'],
  ['POST', '/campaigns/:id/rollback', 'CAMPAIGN_WRITE'],
  ['GET', '/campaigns/:id/audit', 'CAMPAIGN_READ'],
  ['GET', '/campaigns/:id/report', 'CAMPAIGN_READ'],
  ['POST', '/campaigns/:id/devices/:deviceId/acknowledge', 'CAMPAIGN_WRITE'],
  ['POST', '/campaigns/:id/approve', 'RELEASE_APPROVE'],
  ['POST', '/campaigns/:id/cancel', 'CAMPAIGN_WRITE'],
];

describe('firmware-api access control (HTTP)', () => {
  let app: INestApplication;
  let baseUrl: string;
  const previousSecret = process.env.JWT_SECRET;

  const token = (permissions: string[]) =>
    signToken(
      {
        iss: 'device-api',
        sub: 'u-1',
        email: 'user@example.com',
        permissions,
        exp: Math.floor(Date.now() / 1000) + 600,
      },
      SECRET,
    );

  const call = (method: string, route: string, permissions?: string[]) =>
    fetch(`${baseUrl}${route.replace(/:[^/]+/g, 'x1')}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(permissions ? { Authorization: `Bearer ${token(permissions)}` } : {}),
      },
      body: method === 'GET' || method === 'DELETE' ? undefined : '{}',
    });

  beforeAll(async () => {
    process.env.JWT_SECRET = SECRET;
    const module = await Test.createTestingModule({
      imports: [AccessControlModule],
      controllers: [AppController, FirmwareController, CampaignController],
      providers: [
        AppService,
        { provide: FirmwareService, useValue: anyService() },
        { provide: CryptoService, useValue: anyService() },
        { provide: AuditService, useValue: anyService() },
        { provide: CampaignService, useValue: anyService() },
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

  const allowed = (status: number) => status !== 401 && status !== 403 && status !== 404;

  it('lists every route the controllers declare', () => {
    const declared = declaredRoutes([AppController, FirmwareController, CampaignController]);
    expect(declared.sort()).toEqual(ROUTES.map(([method, path]) => `${method} ${path}`).sort());
  });

  it.each(ROUTES)('%s %s needs %s', async (method, path, rule) => {
    const anonymous = await call(method, path);
    if (rule === 'public') {
      expect(allowed(anonymous.status)).toBe(true);
      return;
    }
    expect(anonymous.status).toBe(401);

    if (rule === 'signed-in') {
      expect(allowed((await call(method, path, [])).status)).toBe(true);
      return;
    }
    // Signed in, but with unrelated permissions only.
    expect((await call(method, path, ['DEVICE_READ', 'AUDIT_READ'])).status).toBe(403);
    expect(allowed((await call(method, path, [rule])).status)).toBe(true);
  });

  it('refuses a token signed with another secret', async () => {
    const forged = signToken(
      { iss: 'device-api', sub: 'u-1', permissions: ['FIRMWARE_WRITE'], exp: 9999999999 },
      'some-other-secret-that-is-at-least-32-bytes',
    );
    const response = await fetch(`${baseUrl}/firmware/catalog`, {
      headers: { Authorization: `Bearer ${forged}` },
    });
    expect(response.status).toBe(401);
  });
});
