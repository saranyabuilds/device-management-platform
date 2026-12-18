/**
 * End-to-end: the whole platform in Docker (tools/e2e/compose.yaml) with five simulated devices.
 * The steps depend on each other and run in order: sign in, release firmware, roll it out to the
 * fleet, watch the rollout fail and roll back, raise a device alert, then read the audit trail.
 */
import { randomBytes } from 'node:crypto';
import { accounts, nextEvent, request, signIn, urls, waitFor } from './support/platform';

const MODEL = 'SENSOR-HUB-X1';
const FLEET_SIZE = 5;

interface Firmware {
  id: string;
  version: string;
  isApproved: boolean;
}

interface Device {
  serialNumber: string;
  firmwareVersion: string;
  connectivityStatus: string;
}

interface CampaignReport {
  status: string;
  totalDevices: number;
  stats: { failed: number; permanentlyFailed: number };
  rollbackStats: { pending: number; success: number; failed: number };
}

interface DeviceAlert {
  id: string;
  deviceId: string;
  rule: string;
  status: string;
  acknowledgedBy: string | null;
  resolvedBy: string | null;
}

interface AuditPage {
  items: { source: string; action: string; actor: string; resourceName?: string }[];
}

let adminToken: string;
let operatorToken: string;
let viewerToken: string;
const firmware: Record<string, Firmware> = {};
let campaignId: string;

async function uploadFirmware(version: string): Promise<Firmware> {
  const form = new FormData();
  form.append('modelId', MODEL);
  form.append('version', version);
  form.append('file', new Blob([new Uint8Array(randomBytes(4096))]), `firmware-${version}.bin`);
  const uploaded = await request<Firmware>('POST', `${urls.firmwareApi}/api/v1/firmware/upload`, {
    token: adminToken,
    form,
  });
  let build = uploaded.body;
  if (uploaded.status === 409) {
    // Left by an earlier run against a stack kept with E2E_KEEP=1: use that build.
    const history = await request<Firmware[]>(
      'GET',
      `${urls.firmwareApi}/api/v1/firmware/model/${MODEL}/history`,
      { token: adminToken },
    );
    const existing = history.body.find((item) => item.version === version);
    if (!existing) throw new Error(`Upload of ${version} conflicted, but no such build exists`);
    if (existing.isApproved) return existing;
    build = existing;
  } else {
    expect(uploaded.status).toBe(201);
  }
  const approved = await request<Firmware>(
    'PATCH',
    `${urls.firmwareApi}/api/v1/firmware/${build.id}/approve`,
    { token: adminToken, json: {} },
  );
  expect(approved.status).toBe(200);
  expect(approved.body.isApproved).toBe(true);
  return approved.body;
}

async function fleet(): Promise<Device[]> {
  const response = await request<{ items: Device[] }>(
    'GET',
    `${urls.deviceApi}/api/v1/devices?serialNumber=E2E&size=50`,
    { token: adminToken },
  );
  return response.body.items ?? [];
}

async function auditEvents(query: Record<string, string>): Promise<AuditPage['items']> {
  const params = new URLSearchParams({ pageSize: '100', ...query });
  const response = await request<AuditPage>(
    'GET',
    `${urls.firmwareApi}/api/v1/audit-logs?${params}`,
    { token: adminToken },
  );
  expect(response.status).toBe(200);
  return response.body.items;
}

describe('sign-in and permissions', () => {
  it('signs in each built-in account', async () => {
    adminToken = await signIn(accounts.admin);
    operatorToken = await signIn(accounts.operator);
    viewerToken = await signIn(accounts.viewer);
  });

  it('offers single sign-on through the configured provider', async () => {
    const settings = await request<{ enabled: boolean; name: string }>(
      'GET',
      `${urls.deviceApi}/api/v1/auth/sso`,
    );
    expect(settings.body).toEqual({ enabled: true, name: 'E2E IdP' });
  });

  it('refuses a wrong password', async () => {
    const response = await request('POST', `${urls.deviceApi}/api/v1/auth/login`, {
      json: { email: accounts.admin.email, password: 'not-the-password' },
    });
    expect(response.status).toBe(401);
  });

  it('refuses requests without a token on every service', async () => {
    for (const url of [
      `${urls.deviceApi}/api/v1/devices`,
      `${urls.firmwareApi}/api/v1/campaigns`,
      `${urls.telemetryApi}/api/v1/telemetry/summary`,
    ]) {
      expect((await request('GET', url)).status).toBe(401);
    }
  });

  it('lets a viewer read but not release firmware', async () => {
    expect(
      (await request('GET', `${urls.firmwareApi}/api/v1/firmware/catalog`, { token: viewerToken }))
        .status,
    ).toBe(200);
    const form = new FormData();
    form.append('modelId', MODEL);
    form.append('version', '9.9.9');
    form.append('file', new Blob([new Uint8Array(randomBytes(16))]), 'firmware.bin');
    const upload = await request('POST', `${urls.firmwareApi}/api/v1/firmware/upload`, {
      token: viewerToken,
      form,
    });
    expect(upload.status).toBe(403);
  });
});

describe('device fleet', () => {
  it('registers every simulated device and sees it online', async () => {
    const devices = await waitFor('the simulated fleet to come online', async () => {
      const current = await fleet();
      const online = current.filter((device) => device.connectivityStatus === 'ONLINE');
      return online.length >= FLEET_SIZE ? current : undefined;
    });
    expect(devices.every((device) => device.firmwareVersion === '1.0.0')).toBe(true);
  });

  it('receives the devices telemetry over mutual TLS', async () => {
    await waitFor('telemetry from the fleet', async () => {
      const summary = await request<{ onlineDeviceCount: number }>(
        'GET',
        `${urls.telemetryApi}/api/v1/telemetry/summary`,
        { token: viewerToken },
      );
      return summary.body.onlineDeviceCount >= FLEET_SIZE ? true : undefined;
    });
  });

  it('pushes the fleet summary as server-sent events, to signed-in users only', async () => {
    const stream = `${urls.telemetryApi}/api/v1/telemetry/summary/stream`;
    expect((await fetch(stream)).status).toBe(401);

    const online = await nextEvent<{ onlineDeviceCount: number }, number>(
      stream,
      viewerToken,
      (summary) => summary.onlineDeviceCount,
    );
    expect(online).toBeGreaterThanOrEqual(FLEET_SIZE);
  });
});

describe('firmware release', () => {
  it('uploads, signs and approves two versions', async () => {
    firmware['1.0.0'] = await uploadFirmware('1.0.0');
    firmware['2.2.0'] = await uploadFirmware('2.2.0');
  });

  it('verifies the stored artifact against its signature', async () => {
    const verified = await request<{ isValid: boolean }>(
      'GET',
      `${urls.firmwareApi}/api/v1/firmware/${firmware['2.2.0'].id}/verify`,
      { token: viewerToken },
    );
    expect(verified.status).toBe(200);
    expect(verified.body.isValid).toBe(true);
  });
});

describe('OTA campaign', () => {
  it('creates a campaign for the model', async () => {
    const created = await request<{ id: string }>('POST', `${urls.firmwareApi}/api/v1/campaigns`, {
      token: operatorToken,
      json: {
        name: `E2E rollout ${Date.now()}`,
        firmwareId: firmware['2.2.0'].id,
        targetModelIds: [MODEL],
        targetRules: [],
        totalDurationSeconds: 600,
        metadata: { pauseOnErrorRate: 50, autoRollback: true },
        stages: [
          {
            stageNumber: 1,
            stageName: 'Everyone',
            devicePercentage: 100,
            pauseCondition: 'none',
            waitDurationSeconds: 0,
          },
        ],
      },
    });
    expect(created.status).toBe(201);
    campaignId = created.body.id;
  });

  it('pushes the start of the campaign to a page watching it', async () => {
    type Pushed = { campaign: { status: string } | null };
    const stream = `${urls.firmwareApi}/api/v1/campaigns/${campaignId}/stream`;
    const before = await nextEvent<Pushed, string>(stream, viewerToken, (e) => e.campaign?.status);

    const started = nextEvent<Pushed, string>(stream, viewerToken, (e) =>
      e.campaign && e.campaign.status !== before ? e.campaign.status : undefined,
    );
    const trigger = await request<{ totalDevices: number }>(
      'POST',
      `${urls.firmwareApi}/api/v1/campaigns/${campaignId}/trigger`,
      {
        token: operatorToken,
      },
    );
    expect(trigger.status).toBe(201);
    // Targets are resolved when the campaign starts.
    expect(trigger.body.totalDevices).toBe(FLEET_SIZE);
    expect(await started).not.toBe(before);
  });

  it('pauses when the devices report failures, and rolls them back', async () => {
    const report = await waitFor('the campaign to pause and roll back', async () => {
      const current = await request<CampaignReport>(
        'GET',
        `${urls.firmwareApi}/api/v1/campaigns/${campaignId}/report`,
        { token: viewerToken },
      );
      const { status, rollbackStats } = current.body;
      return status === 'PAUSED' && rollbackStats.success > 0 && rollbackStats.pending === 0
        ? current.body
        : undefined;
    });
    expect(report.stats.failed + report.stats.permanentlyFailed).toBeGreaterThan(0);
    expect(report.rollbackStats.failed).toBe(0);
  });

  it('leaves the rolled-back devices on the previous version', async () => {
    const devices = await waitFor('the devices to report 1.0.0 again', async () => {
      const current = await fleet();
      return current.every((device) => device.firmwareVersion === '1.0.0') ? current : undefined;
    });
    expect(devices).toHaveLength(FLEET_SIZE);
  });
});

describe('device alerts', () => {
  let alert: DeviceAlert;

  it('opens an alert when a device reports a critical battery', async () => {
    const fault = await fetch(`${urls.simulator}/fault?type=battery`);
    expect(fault.status).toBe(200);
    alert = await waitFor('a battery alert', async () => {
      const alerts = await request<DeviceAlert[]>(
        'GET',
        `${urls.telemetryApi}/api/v1/telemetry/alerts?status=OPEN`,
        { token: viewerToken },
      );
      return alerts.body.find((item) => item.rule === 'BATTERY_CRITICAL');
    });
  });

  it('lets an operator acknowledge it but not a viewer', async () => {
    const path = `${urls.telemetryApi}/api/v1/telemetry/alerts/${alert.id}/acknowledge`;
    expect((await request('POST', path, { token: viewerToken, json: {} })).status).toBe(403);
    const acknowledged = await request<DeviceAlert>('POST', path, {
      token: operatorToken,
      json: { note: 'Replacing the battery' },
    });
    expect(acknowledged.status).toBe(200);
    expect(acknowledged.body.status).toBe('ACKNOWLEDGED');
    expect(acknowledged.body.acknowledgedBy).toBe(accounts.operator.email);
  });

  it('closes it by itself once the readings recover', async () => {
    await fetch(`${urls.simulator}/recover`);
    const resolved = await waitFor('the alert to resolve', async () => {
      const alerts = await request<DeviceAlert[]>(
        'GET',
        `${urls.telemetryApi}/api/v1/telemetry/alerts?status=RESOLVED&deviceId=${alert.deviceId}`,
        { token: viewerToken },
      );
      return alerts.body.find((item) => item.id === alert.id);
    });
    expect(resolved.resolvedBy).toBe('system');
  });
});

describe('audit trail', () => {
  it('records sign-ins from device-api', async () => {
    const events = await waitFor('sign-in events in the audit trail', async () => {
      const found = await auditEvents({ source: 'access', action: 'LOGIN_FAILED' });
      return found.length > 0 ? found : undefined;
    });
    expect(events[0].actor).toBe(accounts.admin.email);
    const logins = await auditEvents({ source: 'access', action: 'LOGIN' });
    expect(logins.map((event) => event.actor)).toEqual(
      expect.arrayContaining([accounts.admin.email, accounts.viewer.email]),
    );
  });

  it('records device registrations and certificates', async () => {
    const registered = await auditEvents({ source: 'device', action: 'REGISTERED' });
    expect(registered.length).toBeGreaterThanOrEqual(FLEET_SIZE);
    const certificates = await auditEvents({ source: 'device', action: 'CERTIFICATE_ISSUED' });
    expect(certificates.length).toBeGreaterThanOrEqual(FLEET_SIZE);
  });

  it('records the release and the automatic pause', async () => {
    const paused = await auditEvents({ source: 'campaign', action: 'PAUSED' });
    expect(paused.length).toBeGreaterThan(0);
    const approvals = await auditEvents({ source: 'firmware' });
    expect(approvals.length).toBeGreaterThan(0);
  });
});
