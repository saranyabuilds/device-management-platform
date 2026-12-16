import { Counter, Gauge } from 'prom-client';
import { metricsRegistry } from '@device-management-platform/observability';

/** OTA commands sent to devices over MQTT: kind is "update" or "rollback". */
export const otaCommandsPublished = new Counter({
  name: 'ota_commands_published_total',
  help: 'OTA commands published to devices',
  labelNames: ['kind'],
  registers: [metricsRegistry],
});

let campaignStatuses: () => string[] = () => [];

/** Where the ota_campaigns gauge reads campaign statuses from at each scrape. */
export function countCampaignsFrom(source: () => string[]): void {
  campaignStatuses = source;
}

/** Campaigns by status (as this copy last read them). */
export const otaCampaigns = new Gauge({
  name: 'ota_campaigns',
  help: 'OTA campaigns by status',
  labelNames: ['status'],
  registers: [metricsRegistry],
  collect() {
    this.reset();
    for (const status of campaignStatuses()) this.inc({ status });
  },
});

/** Device reports on an update or rollback, by the status they report. */
export const otaDeviceResults = new Counter({
  name: 'ota_device_results_total',
  help: 'Update and rollback results reported by devices',
  labelNames: ['status', 'rollback'],
  registers: [metricsRegistry],
});
