import { Counter, Gauge } from 'prom-client';
import { metricsRegistry } from '@device-management-platform/observability';

/** Readings and heartbeats taken in, by kind (telemetry, heartbeat) and source (mqtt, kafka, http). */
export const telemetryMessages = new Counter({
  name: 'telemetry_messages_total',
  help: 'Device readings and heartbeats ingested',
  labelNames: ['kind', 'source'],
  registers: [metricsRegistry],
});

export interface FleetCounts {
  online: number;
  offline: number;
  alertsBySeverity: Record<string, number>;
}

let fleetCounts: () => Promise<FleetCounts> = async () => ({
  online: 0,
  offline: 0,
  alertsBySeverity: {},
});

/** Where the fleet gauges read their numbers from at each scrape. */
export function countFleetFrom(source: () => Promise<FleetCounts>): void {
  fleetCounts = source;
}

/** One read per scrape, shared by both gauges. */
let pending: Promise<FleetCounts> | null = null;
function readFleetCounts(): Promise<FleetCounts> {
  pending ??= fleetCounts().finally(() => setTimeout(() => (pending = null), 1_000));
  return pending;
}

export const fleetDevices = new Gauge({
  name: 'telemetry_devices',
  help: 'Devices reporting telemetry, by state (online: a heartbeat within the online window)',
  labelNames: ['state'],
  registers: [metricsRegistry],
  async collect() {
    const counts = await readFleetCounts();
    this.set({ state: 'online' }, counts.online);
    this.set({ state: 'offline' }, counts.offline);
  },
});

export const activeAlerts = new Gauge({
  name: 'device_alerts_active',
  help: 'Open or acknowledged device health alerts, by severity',
  labelNames: ['severity'],
  registers: [metricsRegistry],
  async collect() {
    const counts = await readFleetCounts();
    for (const severity of ['WARNING', 'CRITICAL']) {
      this.set({ severity }, counts.alertsBySeverity[severity] ?? 0);
    }
  },
});
