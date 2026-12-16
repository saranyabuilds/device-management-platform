/**
 * End-to-end: revoking a device's certificate disconnects that device at once, and only it.
 * Two probe devices of their own model (so the fleet and campaign tests do not see them) enrol,
 * connect to the broker's device listener with their certificates, and one is revoked.
 */
import { generateKeyPairSync } from 'node:crypto';
import { connect, type MqttClient } from 'mqtt';
import { accounts, request, signIn, urls, waitFor } from './support/platform';

const BROKER_URL = process.env['E2E_BROKER_URL'] ?? 'mqtts://127.0.0.1:18883';

interface Probe {
  serial: string;
  keyPem: string;
  certPem: string;
  caPem: string;
  client?: MqttClient;
  closes: number;
}

let operatorToken: string;
let adminToken: string;
const run = Date.now().toString(36).toUpperCase();
const revoked: Probe = { serial: `PROBE-${run}-A`, keyPem: '', certPem: '', caPem: '', closes: 0 };
const kept: Probe = { serial: `PROBE-${run}-B`, keyPem: '', certPem: '', caPem: '', closes: 0 };

async function enrol(probe: Probe): Promise<void> {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  probe.keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const registered = await request('POST', `${urls.deviceApi}/api/v1/devices`, {
    token: operatorToken,
    json: {
      serialNumber: probe.serial,
      deviceModel: 'E2E-PROBE',
      firmwareVersion: '1.0.0',
      customerId: 'e2e',
      location: 'test',
    },
  });
  expect(registered.status).toBe(201);
  const issued = await request<{ certificatePem: string; caCertificatePem: string }>(
    'POST',
    `${urls.deviceApi}/api/v1/devices/${probe.serial}/certificate`,
    {
      token: operatorToken,
      json: { publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() },
    },
  );
  expect(issued.status).toBe(201);
  probe.certPem = issued.body.certificatePem;
  probe.caPem = issued.body.caCertificatePem;
}

/** Connects once, without reconnecting; resolves true when the broker accepts the session. */
function connectProbe(probe: Probe): Promise<boolean> {
  return new Promise((resolve) => {
    const client = connect(BROKER_URL, {
      // The broker replaces any client ID with the certificate's serial number.
      clientId: `probe-${Math.random().toString(16).slice(2)}`,
      key: probe.keyPem,
      cert: probe.certPem,
      ca: probe.caPem,
      servername: 'mqtt',
      rejectUnauthorized: true,
      reconnectPeriod: 0,
      connectTimeout: 10_000,
    });
    probe.client = client;
    let settled = false;
    const settle = (accepted: boolean) => {
      if (!settled) {
        settled = true;
        resolve(accepted);
      }
    };
    client.on('connect', () => settle(true));
    client.on('close', () => {
      probe.closes += 1;
      settle(false);
    });
    client.on('error', () => settle(false));
  });
}

afterAll(() => {
  revoked.client?.end(true);
  kept.client?.end(true);
});

describe('certificate revocation', () => {
  it('enrols two devices that connect with their certificates', async () => {
    operatorToken = await signIn(accounts.operator);
    adminToken = await signIn(accounts.admin);
    await enrol(revoked);
    await enrol(kept);
    expect(await connectProbe(revoked)).toBe(true);
    expect(await connectProbe(kept)).toBe(true);
  });

  it('disconnects the revoked device within seconds, without restarting the broker', async () => {
    const response = await request(
      'DELETE',
      `${urls.deviceApi}/api/v1/devices/${revoked.serial}/certificate`,
      { token: operatorToken },
    );
    expect(response.status).toBe(200);

    await waitFor(
      'the revoked device to be disconnected',
      async () => (revoked.closes > 0 ? true : undefined),
      30_000,
      250,
    );
    // A broker restart would have closed every session; the other device is still connected.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(kept.closes).toBe(0);
    expect(kept.client?.connected).toBe(true);
  });

  it('refuses the revoked certificate when it tries to reconnect', async () => {
    expect(await connectProbe(revoked)).toBe(false);
  });

  it('still carries the other device messages', async () => {
    await new Promise<void>((resolve, reject) =>
      kept.client?.publish(
        `devices/${kept.serial}/telemetry`,
        JSON.stringify({ battery: 80 }),
        { qos: 1 },
        (error) => (error ? reject(error) : resolve()),
      ),
    );
  });

  it('records the revocation in the audit trail', async () => {
    await waitFor('the revocation in the audit trail', async () => {
      const page = await request<{ items: { resourceId: string }[] }>(
        'GET',
        `${urls.firmwareApi}/api/v1/audit-logs?source=device&action=CERTIFICATE_REVOKED&search=${revoked.serial}`,
        { token: adminToken },
      );
      return page.body.items.some((event) => event.resourceId === revoked.serial)
        ? true
        : undefined;
    });
  });
});
