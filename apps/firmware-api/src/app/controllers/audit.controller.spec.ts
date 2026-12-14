import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { signToken } from '../auth/testing';
import { AuthContextMiddleware } from '../auth/auth-context.middleware';
import { PermissionGuard } from '../auth/permission.guard';
import { AuditService } from '../services/audit.service';
import { AuditController } from './audit.controller';

const SECRET = 'audit-controller-test-secret-32-bytes!!';

describe('AuditController (HTTP)', () => {
  let app: INestApplication;
  let baseUrl: string;
  const get = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${baseUrl}${path}`, { headers });
  let audit: AuditService;
  const previousSecret = process.env.JWT_SECRET;

  const token = (permissions: string[], exp = Math.floor(Date.now() / 1000) + 600) =>
    signToken(
      {
        iss: 'device-api',
        sub: 'u-1',
        email: 'auditor@example.com',
        name: 'Auditor',
        roles: ['ADMIN'],
        permissions,
        exp,
      },
      SECRET,
    );

  beforeAll(async () => {
    process.env.JWT_SECRET = SECRET;
    delete process.env.FIRMWARE_DATABASE_URL;
    const module = await Test.createTestingModule({
      controllers: [AuditController],
      providers: [AuditService, PermissionGuard],
    }).compile();
    app = module.createNestApplication();
    const middleware = new AuthContextMiddleware();
    app.use(middleware.use.bind(middleware));
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
    audit = module.get(AuditService);
    await audit.record({
      actor: 'system',
      source: 'campaign',
      action: 'STARTED',
      resourceType: 'campaign',
      resourceId: 'c-1',
      resourceName: 'Pilot',
    });
  });

  afterAll(async () => {
    await app.close();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  it('refuses a request without a token', async () => {
    expect((await get('/audit-logs')).status).toBe(401);
  });

  it('refuses an expired token, so the portal renews its session', async () => {
    const response = await get('/audit-logs', {
      Authorization: `Bearer ${token(['AUDIT_READ'], 1000)}`,
    });
    expect(response.status).toBe(401);
  });

  it('refuses a user without AUDIT_READ', async () => {
    const response = await get('/audit-logs', {
      Authorization: `Bearer ${token(['DEVICE_READ'])}`,
    });
    expect(response.status).toBe(403);
  });

  it('lists events for a user with AUDIT_READ', async () => {
    const response = await get('/audit-logs?source=campaign', {
      Authorization: `Bearer ${token(['AUDIT_READ'])}`,
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ total: 1, page: 0, pageSize: 25 });
    expect(body.items[0]).toMatchObject({ action: 'STARTED', resourceName: 'Pilot' });
  });

  it('exports CSV as an attachment and records who exported it', async () => {
    const response = await get('/audit-logs/export', {
      Authorization: `Bearer ${token(['AUDIT_READ'])}`,
      'X-Forwarded-For': '203.0.113.9',
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Time (UTC),Actor');
    expect(response.headers.get('content-type')).toContain('text/csv');
    expect(response.headers.get('content-disposition')).toMatch(/attachment; filename="audit-log-/);

    const { items } = await audit.query({ action: 'EXPORTED' });
    expect(items[0]).toMatchObject({ actor: 'auditor@example.com', ipAddress: '203.0.113.9' });
  });
});
