import { createServer, type Server } from 'node:http';
import { connect, type MqttClient } from 'mqtt';
import { parseDuration } from './duration';
import {
  DEVICE_FAULTS,
  type DeviceFault,
  type DeviceMetrics,
  initialMetrics,
  nextMetrics,
  recoveredMetrics,
} from './device-telemetry';
import {
  certificateIsCurrent,
  deviceToken,
  loadOrCreateKey,
  publicKeyPem,
  readCertificate,
  saveCertificate,
} from './device-identity';
import { executeOtaCommand, type OtaCommand } from './ota-executor';

/**
 * OTA agent: a fleet of virtual devices that stay connected, receive OTA commands from the
 * campaign engine and report back, the way real devices would.
 *
 * For each device it:
 *  1. registers the device in device-api (or reuses it if it already exists), with an account
 *     holding DEVICE_WRITE, as a factory would when provisioning,
 *  2. creates the device's own key pair and has device-api's CA issue its client certificate
 *     (kept in the credentials folder and reused while it stays valid),
 *  3. connects to the broker over TLS with that certificate and listens on
 *     devices/{serialNumber}/ota/update (the broker allows it only its own topics),
 *  4. downloads the firmware, checks its SHA-256 and RSA signature, "installs" it,
 *  5. reports IN_PROGRESS, then SUCCESS or FAILED on campaigns/{campaignId}/devices/{serial}/ack,
 *  6. sends heartbeats to device-api, signed with its own key (no user account).
 *
 * It also streams live telemetry like a real fleet: heartbeats on devices/{serial}/heartbeat and
 * readings (battery, temperature, CPU…) on devices/{serial}/telemetry. Faults can be switched on
 * from the keyboard or the local control page to demo alerts.
 */
export interface OtaAgentConfig {
  count: number;
  serialPrefix: string;
  model: string;
  firmwareVersion: string;
  customerId: string;
  locations: string[];
  brokerUrl: string;
  deviceApiUrl: string;
  firmwareApiUrl: string;
  /** Account used only to register devices and request their certificates (DEVICE_WRITE). */
  email: string;
  password: string;
  /** Folder for the devices' private keys and certificates. */
  credentialsDir: string;
  /** Firmware versions every device fails to install (to demo an automatic pause and rollback). */
  failVersions: string[];
  /** Chance (0–100) that any single update fails. */
  failRate: number;
  minInstallMs: number;
  maxInstallMs: number;
  heartbeatIntervalMs: number;
  telemetryIntervalMs: number;
  /** Port of the local control page (0 disables it). */
  controlPort: number;
  /** Address the control page listens on; 0.0.0.0 inside a container. */
  controlHost: string;
}

export interface AgentDevice {
  serialNumber: string;
  firmwareVersion: string;
  location: string;
  /** Commands for one device run one after another, like a real device's update agent. */
  queue: Promise<void>;
  metrics: DeviceMetrics;
  faults: Set<DeviceFault>;
  installing: boolean;
  /** The device's private key (PEM) and client certificate, once provisioned. */
  keyPem?: string;
  certPem?: string;
  /** The certificate device-api lists for the device, as a hex serial number. */
  registryCertificateId?: string | null;
}

interface PublicKeyEntry {
  publicKeyId: string;
  publicKey: string;
  current: boolean;
}

const defaults: OtaAgentConfig = {
  count: 10,
  serialPrefix: 'SIM',
  model: 'SENSOR-HUB-X1',
  firmwareVersion: '1.0.0',
  customerId: 'demo-customer',
  locations: ['berlin', 'munich', 'hamburg'],
  brokerUrl: 'mqtts://localhost:8883',
  deviceApiUrl: 'http://localhost:8080',
  firmwareApiUrl: 'http://localhost:3001',
  email: 'operator@example.com',
  password: 'ChangeMe123!',
  credentialsDir: '.device-simulator/credentials',
  failVersions: [],
  failRate: 0,
  minInstallMs: 2000,
  maxInstallMs: 6000,
  heartbeatIntervalMs: 15_000,
  telemetryIntervalMs: 5_000,
  controlPort: 3010,
  controlHost: '127.0.0.1',
};

const usage = `Usage: pnpm simulate:ota -- [options]

  --count <n>               virtual devices (default 10)
  --model <id>              device model, must match the firmware's model ID (default SENSOR-HUB-X1)
  --firmware-version <v>    version the devices start on (default 1.0.0)
  --serial-prefix <p>       serial numbers become <p>-<MODEL>-001… (default SIM)
  --fail-versions <list>    versions that always fail to install, e.g. 2.2.0
  --fail-rate <0-100>       chance any update fails (default 0)
  --install-time <min-max>  simulated install time, e.g. 2s-6s
  --telemetry-interval <d>  how often devices send readings (default 5s)
  --heartbeat-interval <d>  how often devices send heartbeats (default 15s)
  --control-port <port>     local page to trigger alerts (default 3010, 0 = off)
  --control-host <address>  address the control page listens on (default 127.0.0.1)
  --broker-url <url>        MQTT broker's device listener, TLS (default mqtts://localhost:8883)
  --device-api-url <url>    default http://localhost:8080
  --firmware-api-url <url>  default http://localhost:3001
  --email / --password      device-api account with DEVICE_WRITE, used to register devices and
                            request their certificates (default the local operator)
  --credentials-dir <dir>   device keys and certificates (default .device-simulator/credentials)
`;

export function parseOtaAgentConfig(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): OtaAgentConfig {
  const config: OtaAgentConfig = {
    ...defaults,
    brokerUrl: env.OTA_AGENT_BROKER_URL ?? env.MQTT_BROKER_URL ?? defaults.brokerUrl,
    deviceApiUrl: env.OTA_AGENT_DEVICE_API_URL ?? defaults.deviceApiUrl,
    firmwareApiUrl: env.OTA_AGENT_FIRMWARE_API_URL ?? defaults.firmwareApiUrl,
    email: env.OTA_AGENT_EMAIL ?? defaults.email,
    password: env.OTA_AGENT_PASSWORD ?? defaults.password,
    credentialsDir: env.OTA_AGENT_CREDENTIALS_DIR ?? defaults.credentialsDir,
    controlHost: env.OTA_AGENT_CONTROL_HOST ?? defaults.controlHost,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') {
      console.log(usage);
      process.exit(0);
    }
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}\n\n${usage}`);
    const [key, inline] = arg.slice(2).split('=', 2);
    const value = inline ?? argv[++index];
    if (value === undefined) throw new Error(`Missing value for --${key}`);

    switch (key) {
      case 'count':
        config.count = positiveInteger(value, 'count');
        break;
      case 'model':
        config.model = value;
        break;
      case 'firmware-version':
        config.firmwareVersion = value;
        break;
      case 'serial-prefix':
        config.serialPrefix = value;
        break;
      case 'customer-id':
        config.customerId = value;
        break;
      case 'fail-versions':
        config.failVersions = value
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        break;
      case 'fail-rate': {
        const rate = Number(value);
        if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
          throw new Error('--fail-rate must be between 0 and 100');
        }
        config.failRate = rate;
        break;
      }
      case 'install-time': {
        const [min, max] = value.split('-');
        config.minInstallMs = parseDuration(min);
        config.maxInstallMs = parseDuration(max ?? min);
        break;
      }
      case 'telemetry-interval':
        config.telemetryIntervalMs = parseDuration(value);
        break;
      case 'heartbeat-interval':
        config.heartbeatIntervalMs = parseDuration(value);
        break;
      case 'control-port':
        config.controlPort = Number(value);
        break;
      case 'control-host':
        config.controlHost = value;
        break;
      case 'broker-url':
        config.brokerUrl = value;
        break;
      case 'device-api-url':
        config.deviceApiUrl = value;
        break;
      case 'firmware-api-url':
        config.firmwareApiUrl = value;
        break;
      case 'email':
        config.email = value;
        break;
      case 'password':
        config.password = value;
        break;
      case 'credentials-dir':
        config.credentialsDir = value;
        break;
      default:
        throw new Error(`Unsupported option: --${key}\n\n${usage}`);
    }
  }
  return config;
}

function positiveInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`--${name} must be a positive integer`);
  }
  return parsed;
}

export function createAgentDevices(config: OtaAgentConfig): AgentDevice[] {
  return Array.from({ length: config.count }, (_, index) => ({
    serialNumber: `${config.serialPrefix}-${config.model}-${String(index + 1).padStart(3, '0')}`,
    firmwareVersion: config.firmwareVersion,
    location: config.locations[index % config.locations.length],
    queue: Promise.resolve(),
    metrics: initialMetrics(),
    faults: new Set<DeviceFault>(),
    installing: false,
  }));
}

/** Why a simulated install should fail, or null to let it succeed. Rollbacks never fail. */
export function simulatedFailure(
  command: Pick<OtaCommand, 'version' | 'rollback'>,
  config: Pick<OtaAgentConfig, 'failVersions' | 'failRate'>,
  random: () => number = Math.random,
): string | null {
  if (command.rollback) return null;
  if (config.failVersions.includes(command.version)) {
    return `Device failed its boot check after installing v${command.version} (simulated)`;
  }
  if (config.failRate > 0 && random() * 100 < config.failRate) {
    return 'Install interrupted: power loss during flashing (simulated)';
  }
  return null;
}

export class OtaAgent {
  private readonly devices: Map<string, AgentDevice>;
  /** One MQTT connection per device, each with the device's own certificate. */
  private readonly clients = new Map<string, MqttClient>();
  private caPem = '';
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private telemetryTimer: NodeJS.Timeout | null = null;
  private controlServer: Server | null = null;
  private accessToken: string | null = null;
  private publicKeys = new Map<string, PublicKeyEntry>();

  constructor(
    private readonly config: OtaAgentConfig,
    private readonly log: (message: string) => void = (message) =>
      console.log(`${new Date().toLocaleTimeString()}  ${message}`),
  ) {
    this.devices = new Map(
      createAgentDevices(config).map((device) => [device.serialNumber, device]),
    );
  }

  async start(): Promise<void> {
    this.log(
      `Starting ${this.devices.size} virtual ${this.config.model} devices on v${this.config.firmwareVersion}`,
    );
    if (this.config.failVersions.length) {
      this.log(
        `Installs of ${this.config.failVersions.join(', ')} will FAIL (simulated bad build)`,
      );
    }
    if (this.config.failRate > 0) this.log(`Random install failure rate: ${this.config.failRate}%`);

    await this.registerDevices();
    await this.provisionCertificates();
    await this.refreshPublicKeys().catch((error) =>
      this.log(`! Could not load signing keys yet: ${error}`),
    );
    await this.connectMqtt();
    await this.sendHeartbeats();
    this.publishTelemetry();
    this.heartbeatTimer = setInterval(
      () => void this.sendHeartbeats(),
      this.config.heartbeatIntervalMs,
    );
    this.telemetryTimer = setInterval(
      () => this.publishTelemetry(),
      this.config.telemetryIntervalMs,
    );
    this.log(
      `Streaming telemetry every ${this.config.telemetryIntervalMs / 1000}s, ` +
        `heartbeats every ${this.config.heartbeatIntervalMs / 1000}s`,
    );
    this.startControlServer();
    this.startKeyboardControls();
    this.log('Ready. Waiting for OTA commands… (Ctrl+C to stop)');
  }

  stop(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.telemetryTimer) clearInterval(this.telemetryTimer);
    this.controlServer?.close();
    for (const client of this.clients.values()) client.end(true);
  }

  // ---- live telemetry ---------------------------------------------------------------------

  private publishMqtt(device: AgentDevice, topic: string, payload: Record<string, unknown>): void {
    const client = this.clients.get(device.serialNumber);
    if (!client?.connected) return;
    client.publish(topic, JSON.stringify(payload), { qos: 0 });
  }

  private publishTelemetry(): void {
    const elapsed = this.config.telemetryIntervalMs / 1000;
    for (const device of this.devices.values()) {
      if (device.faults.has('offline')) continue;
      device.metrics = nextMetrics(device.metrics, elapsed, {
        busy: device.installing,
        faults: device.faults,
      });
      this.publishMqtt(device, `devices/${device.serialNumber}/telemetry`, {
        timestamp: new Date().toISOString(),
        ...device.metrics,
      });
    }
  }

  private publishHeartbeat(device: AgentDevice): void {
    this.publishMqtt(device, `devices/${device.serialNumber}/heartbeat`, {
      timestamp: new Date().toISOString(),
      firmwareVersion: device.firmwareVersion,
      status: 'ONLINE',
    });
  }

  // ---- demo controls ----------------------------------------------------------------------

  /** Switch a fault on for one device (or the next healthy device when none is given). */
  applyFault(fault: DeviceFault, serialNumber?: string): AgentDevice | null {
    const device = serialNumber
      ? this.devices.get(serialNumber)
      : Array.from(this.devices.values()).find((candidate) => !candidate.faults.has(fault));
    if (!device) return null;
    device.faults.add(fault);
    if (fault !== 'offline') {
      device.metrics = nextMetrics(device.metrics, 0, { faults: device.faults });
      this.publishTelemetryFor(device);
    }
    this.log(`⚠ ${device.serialNumber}: ${DEVICE_FAULTS[fault]}`);
    return device;
  }

  /** Clear all faults on one device, or on every device. */
  recover(serialNumber?: string): AgentDevice[] {
    const targets = serialNumber
      ? [this.devices.get(serialNumber)].filter((d): d is AgentDevice => !!d)
      : Array.from(this.devices.values()).filter((device) => device.faults.size > 0);
    for (const device of targets) {
      device.faults.clear();
      device.metrics = recoveredMetrics(device.metrics);
      this.publishHeartbeat(device);
      this.publishTelemetryFor(device);
      this.log(`✓ ${device.serialNumber}: back to normal`);
    }
    return targets;
  }

  private publishTelemetryFor(device: AgentDevice): void {
    this.publishMqtt(device, `devices/${device.serialNumber}/telemetry`, {
      timestamp: new Date().toISOString(),
      ...device.metrics,
    });
  }

  private startKeyboardControls(): void {
    if (!process.stdin.isTTY) {
      this.log('(No keyboard here: use the control page to trigger alerts.)');
      return;
    }
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    const keys: Record<string, () => void> = {
      b: () => void this.applyFault('battery'),
      t: () => void this.applyFault('temperature'),
      c: () => void this.applyFault('cpu'),
      o: () => void this.applyFault('offline'),
      r: () => void this.recover(),
      h: () => this.printKeys(),
    };
    process.stdin.on('data', (key: string) => {
      if (key === '\u0003') process.kill(process.pid, 'SIGINT'); // Ctrl+C
      keys[key.toLowerCase()]?.();
    });
    this.printKeys();
  }

  private printKeys(): void {
    this.log(
      'Keys: [b] low battery  [t] overheat  [c] CPU spike  [o] device offline  [r] recover all  [h] help',
    );
  }

  private startControlServer(): void {
    if (!this.config.controlPort) return;
    this.controlServer = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const device = url.searchParams.get('device') ?? undefined;
      const reply = (status: number, body: string) => {
        response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(body);
      };

      if (url.pathname === '/fault') {
        const fault = url.searchParams.get('type') as DeviceFault | null;
        if (!fault || !(fault in DEVICE_FAULTS)) return reply(400, 'Unknown fault type');
        const target = this.applyFault(fault, device);
        if (!target) return reply(404, 'No matching device');
      } else if (url.pathname === '/recover') {
        this.recover(device);
      } else if (url.pathname !== '/') {
        return reply(404, 'Not found');
      }
      reply(200, this.controlPage());
    });
    this.controlServer.on('error', (error) =>
      this.log(`! Control page not available on port ${this.config.controlPort}: ${error.message}`),
    );
    this.controlServer.listen(this.config.controlPort, this.config.controlHost, () =>
      this.log(`Control page: http://localhost:${this.config.controlPort}`),
    );
  }

  private controlPage(): string {
    const rows = Array.from(this.devices.values())
      .map((d) => {
        const m = d.metrics;
        const faults = [...d.faults].join(', ') || 'healthy';
        return `<tr><td>${d.serialNumber}</td><td>v${d.firmwareVersion}</td><td>${m.battery}%</td>
          <td>${m.temperatureCelsius}°C</td><td>${m.cpuUsagePercent}%</td><td>${faults}</td>
          <td><a href="/recover?device=${d.serialNumber}">recover</a></td></tr>`;
      })
      .join('');
    const buttons = (Object.keys(DEVICE_FAULTS) as DeviceFault[])
      .map((fault) => `<a class="btn" href="/fault?type=${fault}">${DEVICE_FAULTS[fault]}</a>`)
      .join('');
    return `<!doctype html><html><head><title>Device fleet controls</title><style>
      body{font:14px system-ui,sans-serif;margin:24px;color:#202124}
      .btn{display:inline-block;margin:0 8px 8px 0;padding:8px 12px;border-radius:6px;
        background:#e8f0fe;color:#0b57d0;text-decoration:none}
      .btn.ok{background:#e6f4ea;color:#137333}
      table{border-collapse:collapse;margin-top:16px}td,th{padding:6px 12px;border-bottom:1px solid #eee;text-align:left}
      </style></head><body><h1>Device fleet controls</h1>
      <p>Each button affects the next healthy device. The dashboard picks it up within 5 seconds.</p>
      ${buttons}<a class="btn ok" href="/recover">Recover all devices</a>
      <table><tr><th>Device</th><th>Firmware</th><th>Battery</th><th>Temp</th><th>CPU</th><th>State</th><th></th></tr>
      ${rows}</table></body></html>`;
  }

  // ---- device-api -------------------------------------------------------------------------

  private async deviceApi(path: string, init: RequestInit = {}, retry = true): Promise<Response> {
    if (!this.accessToken) await this.signIn();
    const response = await fetch(`${this.config.deviceApiUrl}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.accessToken}`,
      },
    });
    if (response.status === 401 && retry) {
      this.accessToken = null;
      return this.deviceApi(path, init, false);
    }
    return response;
  }

  private async signIn(): Promise<void> {
    const response = await fetch(`${this.config.deviceApiUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: this.config.email, password: this.config.password }),
    });
    if (!response.ok) {
      throw new Error(`device-api sign-in failed (${response.status}) for ${this.config.email}`);
    }
    this.accessToken = ((await response.json()) as { accessToken: string }).accessToken;
  }

  private async registerDevices(): Promise<void> {
    let created = 0;
    let existing = 0;
    for (const device of this.devices.values()) {
      const response = await this.deviceApi('/api/v1/devices', {
        method: 'POST',
        body: JSON.stringify({
          serialNumber: device.serialNumber,
          deviceModel: this.config.model,
          firmwareVersion: device.firmwareVersion,
          customerId: this.config.customerId,
          location: device.location,
        }),
      });
      if (response.ok) {
        created += 1;
        device.registryCertificateId = null;
        continue;
      }
      if (response.status !== 409) {
        throw new Error(
          `Registering ${device.serialNumber} failed (${response.status}): ${await response.text()}`,
        );
      }
      // Already registered: carry on from the version the registry knows about.
      existing += 1;
      const current = await this.deviceApi(`/api/v1/devices/${device.serialNumber}`);
      if (current.ok) {
        const body = (await current.json()) as {
          firmwareVersion?: string;
          location?: string;
          certificate?: { certificateId?: string; status?: string } | null;
        };
        device.firmwareVersion = body.firmwareVersion ?? device.firmwareVersion;
        device.location = body.location ?? device.location;
        device.registryCertificateId =
          body.certificate?.status === 'ISSUED' ? body.certificate.certificateId : null;
      }
    }
    this.log(`Device registry: ${created} registered, ${existing} already existed`);
    for (const device of this.devices.values()) {
      this.log(`  ${device.serialNumber}  v${device.firmwareVersion}  ${device.location}`);
    }
  }

  /** The device reports to device-api itself, signing the request with its own key. */
  private async sendHeartbeat(device: AgentDevice): Promise<void> {
    if (!device.keyPem) return;
    const response = await fetch(
      `${this.config.deviceApiUrl}/api/v1/devices/${device.serialNumber}/heartbeat`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Device ${deviceToken(device.serialNumber, device.keyPem)}`,
        },
        body: JSON.stringify({
          timestamp: new Date().toISOString(),
          firmwareVersion: device.firmwareVersion,
        }),
      },
    );
    if (!response.ok) {
      this.log(`! Heartbeat for ${device.serialNumber} failed (${response.status})`);
    }
  }

  private async sendHeartbeats(): Promise<void> {
    for (const device of this.devices.values()) {
      if (device.faults.has('offline')) continue;
      this.publishHeartbeat(device);
      await this.sendHeartbeat(device).catch((error) =>
        this.log(`! Heartbeat for ${device.serialNumber} failed: ${error}`),
      );
    }
  }

  // ---- device certificates ----------------------------------------------------------------

  /**
   * Gives every device its key pair and a client certificate from device-api's CA. A stored
   * certificate is reused while it is the one device-api lists for the device and still valid;
   * otherwise (first run, revoked, new CA) a new one is requested for the same key.
   */
  private async provisionCertificates(): Promise<void> {
    const ca = await fetch(`${this.config.deviceApiUrl}/api/v1/devices/ca`);
    if (!ca.ok) throw new Error(`Could not fetch the device CA (${ca.status})`);
    this.caPem = await ca.text();

    let issued = 0;
    for (const device of this.devices.values()) {
      device.keyPem = loadOrCreateKey(this.config.credentialsDir, device.serialNumber);
      const stored = readCertificate(this.config.credentialsDir, device.serialNumber);
      if (
        stored &&
        certificateIsCurrent(stored, device.keyPem, this.caPem, device.registryCertificateId)
      ) {
        device.certPem = stored;
        continue;
      }
      const response = await this.deviceApi(`/api/v1/devices/${device.serialNumber}/certificate`, {
        method: 'POST',
        body: JSON.stringify({ publicKeyPem: publicKeyPem(device.keyPem) }),
      });
      if (!response.ok) {
        throw new Error(
          `Certificate for ${device.serialNumber} failed (${response.status}): ${await response.text()}`,
        );
      }
      device.certPem = ((await response.json()) as { certificatePem: string }).certificatePem;
      saveCertificate(this.config.credentialsDir, device.serialNumber, device.certPem);
      issued += 1;
    }
    this.log(
      `Device certificates: ${issued} issued, ${this.devices.size - issued} reused (${this.config.credentialsDir})`,
    );
  }

  // ---- signing keys -----------------------------------------------------------------------

  /**
   * Demo shortcut: devices fetch the platform's public keys over HTTP. A real device ships with
   * its trusted public keys built in (or receives them in a signed key update), never from an
   * unauthenticated endpoint.
   */
  private async refreshPublicKeys(): Promise<void> {
    const response = await fetch(
      `${this.config.firmwareApiUrl}/api/v1/firmware/signing-key/public-keys`,
    );
    if (!response.ok) throw new Error(`firmware-api returned ${response.status}`);
    const keys = (await response.json()) as PublicKeyEntry[];
    this.publicKeys = new Map(keys.map((key) => [key.publicKeyId, key]));
  }

  private async publicKeyFor(publicKeyId?: string): Promise<string | null> {
    const find = () =>
      publicKeyId
        ? this.publicKeys.get(publicKeyId)
        : Array.from(this.publicKeys.values()).find((key) => key.current);
    if (!find()) await this.refreshPublicKeys().catch(() => undefined);
    return find()?.publicKey ?? null;
  }

  // ---- MQTT -------------------------------------------------------------------------------

  private async connectMqtt(): Promise<void> {
    await Promise.all(Array.from(this.devices.values(), (device) => this.connectDevice(device)));
    this.log(
      `${this.clients.size} devices connected to ${this.config.brokerUrl} with their own certificates`,
    );
  }

  /** Connects one device with its client certificate and subscribes to its own command topic. */
  private connectDevice(device: AgentDevice): Promise<void> {
    return new Promise((resolve, reject) => {
      const topic = `devices/${device.serialNumber}/ota/update`;
      const client = connect(this.config.brokerUrl, {
        clientId: device.serialNumber,
        key: device.keyPem,
        cert: device.certPem,
        ca: this.caPem,
        rejectUnauthorized: true,
        reconnectPeriod: 2000,
        connectTimeout: 10_000,
      });
      this.clients.set(device.serialNumber, client);
      let first = true;
      client.on('connect', () => {
        client.subscribe(topic, { qos: 1 }, (error, granted) => {
          // The broker answers a refused subscription with reason code 128.
          const refused =
            error ?? (granted?.[0]?.qos === 128 ? new Error(`${topic} refused`) : null);
          if (first) {
            first = false;
            return refused ? reject(refused) : resolve();
          }
          if (refused) this.log(`! ${device.serialNumber}: ${refused.message}`);
        });
      });
      client.on('error', (error) => {
        if (first) {
          first = false;
          reject(new Error(`${device.serialNumber}: ${error.message}`));
        } else {
          this.log(`! ${device.serialNumber}: MQTT ${error.message}`);
        }
      });
      client.on('message', (messageTopic, message) => void this.onCommand(messageTopic, message));
    });
  }

  private publishAck(
    campaignId: string,
    serialNumber: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const client = this.clients.get(serialNumber);
      if (!client) return reject(new Error('MQTT not connected'));
      client.publish(
        `campaigns/${campaignId}/devices/${serialNumber}/ack`,
        JSON.stringify({ ...payload, acknowledgedAt: new Date().toISOString() }),
        { qos: 1 },
        (error) => (error ? reject(error) : resolve()),
      );
    });
  }

  private async onCommand(topic: string, message: Buffer): Promise<void> {
    const serialNumber = topic.split('/')[1];
    const device = this.devices.get(serialNumber);
    if (!device) return; // a device this agent does not simulate

    let command: OtaCommand;
    try {
      command = JSON.parse(message.toString()) as OtaCommand;
    } catch {
      this.log(`! ${serialNumber}: ignored a malformed OTA command`);
      return;
    }
    device.queue = device.queue.then(() => this.runCommand(device, command));
  }

  private async runCommand(device: AgentDevice, command: OtaCommand): Promise<void> {
    const { serialNumber } = device;
    const action = command.rollback ? 'ROLLBACK to' : 'update to';
    try {
      this.log(`→ ${serialNumber}: received ${action} v${command.version}`);
      device.installing = true;
      await this.publishAck(command.campaignId, serialNumber, { status: 'IN_PROGRESS' });

      const { minInstallMs, maxInstallMs } = this.config;
      await sleep(minInstallMs + Math.random() * Math.max(0, maxInstallMs - minInstallMs));

      const publicKey = await this.publicKeyFor(command.publicKeyId);
      let result = publicKey
        ? await executeOtaCommand(command, publicKey, device.firmwareVersion)
        : {
            status: 'FAILED' as const,
            firmwareVersion: device.firmwareVersion,
            downloadedAt: undefined,
            installedAt: undefined,
            errorMessage: `Untrusted signing key ${command.publicKeyId ?? '(none)'}`,
          };

      const injected = result.status === 'SUCCESS' ? simulatedFailure(command, this.config) : null;
      if (injected) {
        result = {
          ...result,
          status: 'FAILED',
          installedAt: undefined,
          firmwareVersion: device.firmwareVersion,
          errorMessage: injected,
        };
      }

      device.installing = false;
      if (result.status === 'SUCCESS') {
        device.firmwareVersion = result.firmwareVersion;
        this.publishHeartbeat(device);
        this.log(`✓ ${serialNumber}: verified and installed v${device.firmwareVersion}`);
      } else {
        this.log(`✗ ${serialNumber}: FAILED ${action} v${command.version}: ${result.errorMessage}`);
      }

      await this.publishAck(command.campaignId, serialNumber, {
        status: result.status,
        downloadedAt: result.downloadedAt,
        installedAt: result.installedAt,
        errorMessage: result.errorMessage,
        firmwareVersion: device.firmwareVersion,
      });
      await this.sendHeartbeat(device).catch(() => undefined);
    } catch (error) {
      device.installing = false;
      this.log(`! ${serialNumber}: error handling OTA command: ${error}`);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
