import { requestContext } from '@device-management-platform/auth';
import { AuditService } from './audit.service';

describe('AuditService (in memory)', () => {
  let service: AuditService;

  const admin = {
    id: 'u-1',
    email: 'admin@example.com',
    name: 'Platform Admin',
    roles: ['SUPER_ADMIN'],
    permissions: ['AUDIT_READ'],
  };

  beforeEach(async () => {
    delete process.env.FIRMWARE_DATABASE_URL;
    service = new AuditService();
    await service.onModuleInit();

    await service.record({
      occurredAt: '2026-12-01T09:00:00Z',
      actor: 'system',
      source: 'campaign',
      action: 'STARTED',
      resourceType: 'campaign',
      resourceId: 'c-1',
      resourceName: 'Pilot rollout',
      details: { targetDevices: 10 },
    });
    await requestContext.run({ user: admin, ipAddress: '198.51.100.4' }, () =>
      service.record({
        occurredAt: '2026-12-02T09:00:00Z',
        source: 'firmware',
        action: 'APPROVE',
        resourceType: 'firmware',
        resourceId: 'fw-1',
        resourceName: 'SENSOR-HUB-X1 2.1.0',
        details: { version: '2.1.0' },
      }),
    );
    await requestContext.run({ user: null, ipAddress: '192.0.2.1' }, () =>
      service.record({
        occurredAt: '2026-12-03T09:00:00Z',
        source: 'firmware',
        action: 'UPLOAD',
        resourceType: 'firmware',
        resourceId: 'fw-2',
        resourceName: 'SENSOR-HUB-X1 2.2.0',
      }),
    );
  });

  it('takes the actor, name and address from the current request', async () => {
    const { items } = await service.query({ action: 'APPROVE' });
    expect(items[0]).toMatchObject({
      actor: 'admin@example.com',
      actorName: 'Platform Admin',
      ipAddress: '198.51.100.4',
    });
  });

  it('records a request without a token as anonymous', async () => {
    const { items } = await service.query({ action: 'UPLOAD' });
    expect(items[0].actor).toBe('anonymous');
  });

  it('lists newest first and pages', async () => {
    const first = await service.query({ pageSize: 2 });
    expect(first.total).toBe(3);
    expect(first.items.map((event) => event.resourceId)).toEqual(['fw-2', 'fw-1']);
    const second = await service.query({ pageSize: 2, page: 1 });
    expect(second.items.map((event) => event.resourceId)).toEqual(['c-1']);
  });

  it('filters by date range, source, action, actor and free text', async () => {
    const ids = async (query: Parameters<AuditService['query']>[0]) =>
      (await service.query(query)).items.map((event) => event.resourceId);

    expect(await ids({ from: '2026-12-02T00:00:00Z', to: '2026-12-02T23:59:59Z' })).toEqual([
      'fw-1',
    ]);
    expect(await ids({ source: 'campaign' })).toEqual(['c-1']);
    expect(await ids({ action: 'upload' })).toEqual(['fw-2']);
    expect(await ids({ actor: 'ADMIN@' })).toEqual(['fw-1']);
    expect(await ids({ search: 'pilot' })).toEqual(['c-1']);
    expect(await ids({ search: 'targetDevices' })).toEqual(['c-1']);
  });

  it('offers the actions and actors seen so far as filter values', async () => {
    expect(await service.filterOptions()).toEqual({
      sources: ['firmware', 'campaign', 'signing-key', 'access', 'device', 'audit'],
      actions: ['APPROVE', 'STARTED', 'UPLOAD'],
      actors: ['admin@example.com', 'anonymous', 'system'],
    });
  });

  it('keeps the first copy when the same event is recorded twice', async () => {
    await service.record({
      id: 'same-id',
      source: 'firmware',
      action: 'DELETE',
      resourceType: 'firmware',
      resourceId: 'fw-9',
    });
    await service.record({
      id: 'same-id',
      source: 'firmware',
      action: 'CHANGED',
      resourceType: 'firmware',
      resourceId: 'fw-9',
    });
    const { items } = await service.query({ search: 'fw-9' });
    expect(items.map((event) => event.action)).toEqual(['DELETE']);
  });

  describe('CSV export', () => {
    it('exports the matching events and records the export', async () => {
      const result = await requestContext.run({ user: admin, ipAddress: null }, () =>
        service.exportCsv({ source: 'firmware' }),
      );
      const lines = result.csv.trim().split('\r\n');
      expect(lines[0]).toBe(
        'Time (UTC),Actor,Actor name,IP address,Source,Action,Resource type,Resource ID,Resource name,Details',
      );
      expect(lines).toHaveLength(3);
      expect(lines[1]).toContain('anonymous');
      expect(lines[2]).toContain('"{""version"":""2.1.0""}"');

      const { items } = await service.query({ source: 'audit' });
      expect(items[0]).toMatchObject({
        action: 'EXPORTED',
        actor: 'admin@example.com',
        details: { filters: { source: 'firmware' }, rows: 2, truncated: false },
      });
    });

    it('neutralises values that a spreadsheet would run as formulas', async () => {
      await service.record({
        occurredAt: '2026-12-04T09:00:00Z',
        actor: '=HYPERLINK("http://evil")',
        source: 'firmware',
        action: 'UPLOAD',
        resourceType: 'firmware',
        resourceId: 'fw-3',
      });
      const { csv } = await service.exportCsv({ search: 'fw-3' });
      expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
    });
  });
});
