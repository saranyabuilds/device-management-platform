import { Injectable, Logger } from '@nestjs/common';
import { CampaignTargetRule, SemanticVersion } from '@device-management-platform/firmware-domain';

/** A device as the campaign engine sees it. `id` is the serial number used in MQTT topics. */
export interface RegistryDevice {
  id: string;
  serialNumber: string;
  modelId: string;
  firmwareVersion: string;
  location?: string;
  status?: string;
  lastSeenAt?: string;
  [key: string]: unknown;
}

interface DeviceApiDevice {
  serialNumber: string;
  deviceModel: string;
  firmwareVersion: string;
  customerId?: string;
  location?: string;
  status?: string;
  lastSeenAt?: string;
}

interface DeviceApiPage {
  items: DeviceApiDevice[];
  totalPages: number;
}

const PAGE_SIZE = 100;

/**
 * Finds the devices a campaign targets by reading the device-api inventory
 * (GET /api/v1/devices) and applying the campaign's target rules.
 *
 * Configuration:
 *   DEVICE_REGISTRY_URL       device-api base URL, e.g. http://localhost:8080
 *   DEVICE_REGISTRY_EMAIL     service account with DEVICE_READ
 *   DEVICE_REGISTRY_PASSWORD
 */
@Injectable()
export class DeviceRegistryService {
  private readonly logger = new Logger(DeviceRegistryService.name);
  private readonly registryUrl = process.env.DEVICE_REGISTRY_URL?.replace(/\/$/, '');
  private accessToken: string | null = null;

  async searchDevices(rules: CampaignTargetRule[]): Promise<RegistryDevice[]> {
    if (!this.registryUrl) {
      this.logger.warn('DEVICE_REGISTRY_URL not configured, returning empty device list');
      return [];
    }

    try {
      const devices = await this.fetchAllDevices();
      const matching = devices.filter((device) => matchesRules(device, rules));
      this.logger.log(`Device search: ${matching.length} of ${devices.length} devices match`);
      return matching;
    } catch (error) {
      this.logger.warn(`Device registry request failed: ${error}`);
      return [];
    }
  }

  async countMatchingDevices(rules: CampaignTargetRule[]): Promise<number> {
    const devices = await this.searchDevices(rules);
    return devices.length;
  }

  private async fetchAllDevices(): Promise<RegistryDevice[]> {
    const devices: RegistryDevice[] = [];
    let page = 0;
    let totalPages = 1;
    while (page < totalPages) {
      const body = await this.getJson<DeviceApiPage>(
        `/api/v1/devices?page=${page}&size=${PAGE_SIZE}`,
      );
      devices.push(...body.items.map(toRegistryDevice));
      totalPages = body.totalPages;
      page += 1;
    }
    return devices;
  }

  private async getJson<T>(path: string, retryOnUnauthorized = true): Promise<T> {
    const token = await this.getAccessToken();
    const response = await fetch(`${this.registryUrl}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (response.status === 401 && retryOnUnauthorized) {
      this.accessToken = null;
      return this.getJson<T>(path, false);
    }
    if (!response.ok) {
      throw new Error(`GET ${path} returned ${response.status}: ${await response.text()}`);
    }
    return (await response.json()) as T;
  }

  private async getAccessToken(): Promise<string | null> {
    if (this.accessToken) return this.accessToken;
    const email = process.env.DEVICE_REGISTRY_EMAIL;
    const password = process.env.DEVICE_REGISTRY_PASSWORD;
    if (!email || !password) return null;

    const response = await fetch(`${this.registryUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (!response.ok) {
      throw new Error(`Device registry sign-in failed: ${response.status}`);
    }
    const body = (await response.json()) as { accessToken: string };
    this.accessToken = body.accessToken;
    return this.accessToken;
  }
}

function toRegistryDevice(device: DeviceApiDevice): RegistryDevice {
  return {
    id: device.serialNumber,
    serialNumber: device.serialNumber,
    modelId: device.deviceModel,
    firmwareVersion: device.firmwareVersion,
    location: device.location,
    status: device.status,
    lastSeenAt: device.lastSeenAt,
    customerId: device.customerId,
  };
}

/** A device matches when it satisfies every rule (rules are ANDed). */
export function matchesRules(device: RegistryDevice, rules: CampaignTargetRule[]): boolean {
  return rules.every((rule) => matchesRule(device, rule));
}

function matchesRule(device: RegistryDevice, rule: CampaignTargetRule): boolean {
  const actual = fieldFor(device, rule.ruleType);
  if (actual === undefined || actual === null || actual === '') return false;

  if (rule.ruleType === 'version') return compareVersions(String(actual), rule);
  if (rule.ruleType === 'last_reported') return compareDates(String(actual), rule);
  return compareText(String(actual), rule);
}

function fieldFor(device: RegistryDevice, ruleType: CampaignTargetRule['ruleType']): unknown {
  switch (ruleType) {
    case 'model':
      return device.modelId;
    case 'version':
      return device.firmwareVersion;
    case 'location':
      return device.location;
    case 'last_reported':
      return device.lastSeenAt;
    case 'group':
      return device.customerId;
    case 'tags':
      return device['tags'];
    default:
      return undefined;
  }
}

function listValues(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function compareText(actual: string, rule: CampaignTargetRule): boolean {
  const left = actual.toLowerCase();
  const right = rule.value.trim().toLowerCase();
  switch (rule.operator) {
    case '=':
      return left === right;
    case 'contains':
      return left.includes(right);
    case 'in':
      return listValues(right).includes(left);
    default:
      return false;
  }
}

function compareVersions(actual: string, rule: CampaignTargetRule): boolean {
  if (rule.operator === 'in') return listValues(rule.value).includes(actual);
  if (rule.operator === 'contains') return actual.includes(rule.value.trim());
  let comparison: number;
  try {
    comparison = semverCompare(new SemanticVersion(actual), new SemanticVersion(rule.value.trim()));
  } catch {
    return false;
  }
  return applyOperator(comparison, rule.operator);
}

function compareDates(actual: string, rule: CampaignTargetRule): boolean {
  const left = Date.parse(actual);
  const right = Date.parse(rule.value.trim());
  if (Number.isNaN(left) || Number.isNaN(right)) return false;
  return applyOperator(Math.sign(left - right), rule.operator);
}

function semverCompare(left: SemanticVersion, right: SemanticVersion): number {
  if (left.equals(right)) return 0;
  return left.isGreaterThan(right) ? 1 : -1;
}

function applyOperator(comparison: number, operator: CampaignTargetRule['operator']): boolean {
  switch (operator) {
    case '=':
      return comparison === 0;
    case '<':
      return comparison < 0;
    case '<=':
      return comparison <= 0;
    case '>':
      return comparison > 0;
    case '>=':
      return comparison >= 0;
    default:
      return false;
  }
}
