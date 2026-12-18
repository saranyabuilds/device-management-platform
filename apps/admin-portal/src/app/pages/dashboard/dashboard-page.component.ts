import { ChangeDetectorRef, Component, inject, OnDestroy, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { MatTooltipModule } from '@angular/material/tooltip';
import { RouterLink } from '@angular/router';
import { AuthService } from '../../core/auth/auth.service';
import { Subscription } from 'rxjs';
import { ApiService } from '../../core/http/api.service';
import { LiveStreamService } from '../../core/http/live-stream.service';
import { MaterialModule } from '../../shared/material/material.module';
import {
  KpiCardComponent,
  PageHeaderComponent,
  RelativeTimePipe,
  StatePanelComponent,
  StatusBadgeComponent,
} from '../../shared/ui';

/** Firmware versions listed in the first-row card. */
const TOP_FIRMWARE_VERSIONS = 3;

interface TelemetrySummary {
  onlineDeviceCount: number;
  offlineDeviceCount?: number;
  totalDevicesReporting: number;
  firmwareDistribution: Record<string, number>;
  healthAlerts: Array<{
    id: string;
    deviceId: string;
    severity: string;
    reason: string;
    status: string;
  }>;
  recentTelemetry: Array<{
    id: string;
    deviceId: string;
    timestamp: string;
    battery?: number;
    cpuUsagePercent?: number;
    temperatureCelsius?: number;
  }>;
}

@Component({
  imports: [
    CommonModule,
    KpiCardComponent,
    MaterialModule,
    MatTooltipModule,
    PageHeaderComponent,
    RelativeTimePipe,
    RouterLink,
    StatePanelComponent,
    StatusBadgeComponent,
  ],
  selector: 'app-dashboard-page',
  template: `
    <app-page-header
      title="Fleet overview"
      subtitle="Live fleet health and platform activity."
      [breadcrumbs]="[{ label: 'Fleet' }, { label: 'Dashboard' }]"
    >
      <span class="refresh-status" [class.refresh-status--stale]="stale" role="status">
        <span class="live-dot" [class.live-dot--paused]="paused || stale" aria-hidden="true"></span>
        @if (stale) {
          Connection lost · showing last data
        } @else if (paused) {
          Auto-refresh paused
        } @else if (lastUpdated) {
          Updated {{ lastUpdated | date: 'mediumTime' }}
        } @else {
          Loading…
        }
      </span>
      <button mat-stroked-button type="button" (click)="togglePaused()">
        <mat-icon>{{ paused ? 'play_arrow' : 'pause' }}</mat-icon>
        <span>{{ paused ? 'Resume' : 'Pause' }}</span>
      </button>
    </app-page-header>

    <section class="metrics-grid" aria-label="Key metrics">
      <app-kpi-card
        label="Reporting devices"
        icon="sensors"
        [value]="(summary?.totalDevicesReporting ?? 0 | number) ?? '0'"
        hint="Devices that have sent telemetry"
        [link]="canReadDevices ? '/devices' : null"
        linkLabel="View inventory"
      />
      <app-kpi-card
        label="Online now"
        icon="wifi"
        tone="success"
        [value]="(summary?.onlineDeviceCount ?? 0 | number) ?? '0'"
        [hint]="onlineHint()"
      />
      <app-kpi-card
        label="Health alerts"
        icon="warning_amber"
        [tone]="criticalCount ? 'danger' : alertCount ? 'warning' : 'success'"
        [value]="alertCount"
        [hint]="criticalCount + ' critical · ' + (alertCount - criticalCount) + ' warning'"
      />
      <app-kpi-card
        label="Active rollouts"
        icon="system_update_alt"
        [value]="activeCampaigns ?? '–'"
        [hint]="
          campaignsError
            ? 'Campaign service unavailable' + (activeCampaigns === null ? '' : ' · last known')
            : 'OTA campaigns rolling out'
        "
        link="/ota-updates"
        linkLabel="View campaigns"
      />
      <article class="distribution-card" aria-labelledby="distribution-title">
        <header class="distribution-head">
          <span id="distribution-title">Firmware distribution</span>
          @if (firmwareDistribution.length) {
            <span class="muted num"
              >{{ firmwareDistribution.length }} version{{
                firmwareDistribution.length === 1 ? '' : 's'
              }}</span
            >
          }
        </header>
        @if (firmwareDistribution.length) {
          <ul class="bar-list">
            @for (item of topFirmware; track item.name) {
              <li>
                <div class="bar-label">
                  <span class="mono">{{
                    item.name === 'unknown' ? 'Unknown' : 'v' + item.name
                  }}</span>
                  <span class="num muted"
                    ><strong>{{ item.count }}</strong> · {{ item.share | percent: '1.0-0' }}</span
                  >
                </div>
                <div class="bar-track" aria-hidden="true">
                  <div class="bar-fill" [style.width.%]="item.share * 100"></div>
                </div>
              </li>
            }
          </ul>
          @if (otherFirmwareCount) {
            <span class="more muted"
              >+{{ otherFirmwareCount }} more version{{ otherFirmwareCount === 1 ? '' : 's' }}</span
            >
          }
        } @else {
          <p class="muted empty">No firmware telemetry received.</p>
        }
      </article>
    </section>

    <section class="dashboard-grid">
      <article class="surface-panel surface-panel--flush recent-panel">
        <header class="panel-header">
          <div>
            <h2>Recent telemetry</h2>
            <p>Latest sensor readings across the fleet</p>
          </div>
        </header>
        @if (recentReadings.length) {
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th scope="col">Device</th>
                  <th scope="col" class="cell-right">Battery</th>
                  <th scope="col" class="cell-right">CPU</th>
                  <th scope="col" class="cell-right">Temperature</th>
                  <th scope="col" class="cell-right">Received</th>
                </tr>
              </thead>
              <tbody>
                @for (record of recentReadings; track record.id) {
                  <tr>
                    <td class="mono">{{ record.deviceId }}</td>
                    <td class="cell-right" [class.reading-bad]="(record.battery ?? 100) < 20">
                      {{ record.battery ?? '–' }}{{ record.battery !== undefined ? '%' : '' }}
                    </td>
                    <td
                      class="cell-right"
                      [class.reading-warn]="(record.cpuUsagePercent ?? 0) > 90"
                    >
                      {{ record.cpuUsagePercent ?? '–'
                      }}{{ record.cpuUsagePercent !== undefined ? '%' : '' }}
                    </td>
                    <td
                      class="cell-right"
                      [class.reading-bad]="(record.temperatureCelsius ?? 0) > 75"
                    >
                      {{ record.temperatureCelsius ?? '–'
                      }}{{ record.temperatureCelsius !== undefined ? ' °C' : '' }}
                    </td>
                    <td class="cell-right muted">
                      <time
                        [attr.datetime]="record.timestamp"
                        [matTooltip]="(record.timestamp | date: 'medium') ?? ''"
                        >{{ record.timestamp | relativeTime }}</time
                      >
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        } @else {
          <app-state-panel data-compact icon="query_stats" title="No telemetry received." />
        }
      </article>
      <article class="surface-panel surface-panel--flush">
        <header class="panel-header">
          <div>
            <h2>Health alerts</h2>
            <p>Critical first</p>
          </div>
          @if (alertCount) {
            <app-status-badge
              [tone]="criticalCount ? 'danger' : 'warning'"
              [label]="alertCount + ' active'"
            />
          }
        </header>
        @if (healthAlerts.length) {
          <ul class="alert-list">
            @for (alert of healthAlerts; track alert.id) {
              <li class="alert-row" [class.critical]="alert.severity === 'CRITICAL'">
                <mat-icon class="alert-icon" aria-hidden="true">{{
                  alert.severity === 'CRITICAL' ? 'error' : 'warning'
                }}</mat-icon>
                <div class="alert-text">
                  <strong class="mono">{{ alert.deviceId }}</strong>
                  <span>{{ alert.reason }}</span>
                </div>
                @if (alert.status === 'ACKNOWLEDGED') {
                  <app-status-badge status="ACKNOWLEDGED" />
                }
                <app-status-badge [status]="alert.severity" />
              </li>
            }
          </ul>
          <a mat-button routerLink="/alerts">Manage alerts</a>
        } @else {
          <app-state-panel
            data-compact
            kind="info"
            icon="check_circle"
            title="No active health alerts."
            message="All reporting devices are within limits."
          />
        }
      </article>
    </section>
  `,
  styles: [
    `
      .metrics-grid {
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr)) minmax(260px, 1.35fr);
        gap: 16px;
      }
      .distribution-card {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 16px 18px;
        border: 1px solid var(--app-border-color);
        border-radius: var(--app-radius);
        background: var(--app-surface);
        box-shadow: var(--app-shadow-sm);
      }
      .distribution-head {
        display: flex;
        justify-content: space-between;
        gap: 8px;
        color: var(--app-text-muted);
        font-size: 0.8125rem;
        font-weight: 500;
      }
      .distribution-head .muted {
        font-weight: 400;
      }
      .more,
      .empty {
        margin: 0;
        font-size: 0.75rem;
      }
      .dashboard-grid {
        display: grid;
        grid-template-columns: minmax(0, 1.7fr) minmax(320px, 1fr);
        gap: 16px;
        margin-top: 16px;
        align-items: start;
      }
      .dashboard-grid .surface-panel + .surface-panel {
        margin-top: 0;
      }
      .refresh-status {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        color: var(--app-text-muted);
        font-size: 0.8125rem;
      }
      .refresh-status--stale {
        color: var(--app-danger-fg);
      }
      .live-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: var(--app-success-dot);
        box-shadow: 0 0 0 3px var(--app-success-bg);
      }
      .live-dot--paused {
        background: var(--app-neutral-dot);
        box-shadow: 0 0 0 3px var(--app-neutral-bg);
      }
      .refresh-status--stale .live-dot {
        background: var(--app-danger-dot);
        box-shadow: 0 0 0 3px var(--app-danger-bg);
      }
      .bar-list,
      .alert-list {
        margin: 0;
        padding: 0;
        list-style: none;
      }
      .bar-list {
        display: grid;
        gap: 10px;
      }
      .bar-label {
        display: flex;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 4px;
        font-size: 0.8125rem;
      }
      .bar-label strong {
        color: var(--app-text);
      }
      .bar-track {
        height: 8px;
        overflow: hidden;
        border-radius: 999px;
        background: var(--app-neutral-bg);
      }
      .bar-fill {
        min-width: 4px;
        height: 100%;
        border-radius: inherit;
        background: var(--app-primary);
      }
      .alert-list {
        max-height: 520px;
        overflow-y: auto;
      }
      .alert-row {
        display: grid;
        grid-template-columns: auto 1fr auto;
        align-items: center;
        gap: 12px;
        padding: 10px 20px;
        border-top: 1px solid var(--app-border-color);
      }
      .alert-icon {
        color: var(--app-warning-dot);
      }
      .alert-row.critical .alert-icon {
        color: var(--app-danger-dot);
      }
      .alert-text {
        display: grid;
        min-width: 0;
      }
      .alert-text span {
        color: var(--app-text-muted);
        font-size: 0.8125rem;
      }
      .reading-bad {
        color: var(--app-danger-fg);
        font-weight: 600;
      }
      .reading-warn {
        color: var(--app-warning-fg);
        font-weight: 600;
      }
      @media (max-width: 1280px) {
        .metrics-grid {
          grid-template-columns: repeat(2, minmax(0, 1fr));
        }
        .distribution-card {
          grid-column: 1 / -1;
        }
      }
      @media (max-width: 1024px) {
        .dashboard-grid {
          grid-template-columns: 1fr;
        }
      }
      @media (max-width: 520px) {
        .metrics-grid {
          grid-template-columns: 1fr;
        }
      }
    `,
  ],
})
export class DashboardPageComponent implements OnInit, OnDestroy {
  private api = inject(ApiService);
  private auth = inject(AuthService);
  // The portal runs without Zone.js: after each refresh, tell Angular to re-render.
  private cdr = inject(ChangeDetectorRef);
  private live = inject(LiveStreamService);
  /** Server-pushed updates of the summary and the campaigns, while not paused. */
  private updates: Subscription | null = null;

  readonly canReadDevices = this.auth.hasPermission('DEVICE_READ');

  summary: TelemetrySummary | null = null;
  firmwareDistribution: Array<{ name: string; count: number; share: number }> = [];
  /** Alerts with critical ones first. */
  healthAlerts: TelemetrySummary['healthAlerts'] = [];
  alertCount = 0;
  criticalCount = 0;
  /** Latest sensor readings (heartbeats carry no readings, so they are left out). */
  recentReadings: TelemetrySummary['recentTelemetry'] = [];
  /** Campaigns rolling out now; null until the campaign service first answers. */
  activeCampaigns: number | null = null;
  /** The last campaign update failed (the count shown, if any, is from an earlier one). */
  campaignsError = false;
  lastUpdated: Date | null = null;
  paused = false;
  /** The last refresh failed: the figures shown are from an earlier one. */
  stale = false;

  ngOnInit(): void {
    this.refresh();
    this.startUpdates();
  }

  ngOnDestroy(): void {
    this.stopUpdates();
  }

  togglePaused(): void {
    this.paused = !this.paused;
    if (this.paused) {
      this.stopUpdates();
    } else {
      this.refresh();
      this.startUpdates();
    }
  }

  onlineHint(): string {
    const reporting = this.summary?.totalDevicesReporting ?? 0;
    const online = this.summary?.onlineDeviceCount ?? 0;
    const offline = this.summary?.offlineDeviceCount ?? Math.max(reporting - online, 0);
    if (!reporting) return 'No devices reporting yet';
    return `${Math.round((online / reporting) * 100)}% of reporting · ${offline} offline`;
  }

  /** The versions shown in the first-row card; the rest are counted as "+N more". */
  get topFirmware() {
    return this.firmwareDistribution.slice(0, TOP_FIRMWARE_VERSIONS);
  }

  get otherFirmwareCount(): number {
    return Math.max(this.firmwareDistribution.length - TOP_FIRMWARE_VERSIONS, 0);
  }

  /**
   * The services push changes as they happen. A failure shows no error message; the page
   * shows "Connection lost" and the rollouts card says the campaign service is unavailable.
   */
  private startUpdates(): void {
    this.stopUpdates();
    this.updates = this.live
      .watch<TelemetrySummary>('telemetry/summary/stream')
      .subscribe((update) => {
        if (update.kind === 'value') this.showSummary(update.value);
        else this.markStale();
      });
    this.updates.add(
      this.live.watch<Array<{ status: string }>>('campaigns/stream').subscribe((update) => {
        if (update.kind === 'value') this.showCampaigns(update.value);
        else this.markCampaignsUnavailable();
      }),
    );
  }

  private stopUpdates(): void {
    this.updates?.unsubscribe();
    this.updates = null;
  }

  /** Loads both once, quietly (on opening the page and on resuming). */
  private refresh(): void {
    this.loadSummary();
    this.loadCampaigns();
  }

  private loadSummary(): void {
    this.api.get<TelemetrySummary>(`telemetry/summary`, undefined, { silent: true }).subscribe({
      next: (data) => this.showSummary(data),
      error: () => this.markStale(),
    });
  }

  private showSummary(data: TelemetrySummary): void {
    this.summary = data;
    const distribution = Object.entries(data?.firmwareDistribution ?? {});
    const total = distribution.reduce((sum, [, count]) => sum + count, 0) || 1;
    this.firmwareDistribution = distribution
      .map(([name, count]) => ({ name, count, share: count / total }))
      .sort((a, b) => b.count - a.count);
    this.healthAlerts = [...(data?.healthAlerts ?? [])].sort(
      (a, b) => severityRank(a.severity) - severityRank(b.severity),
    );
    this.alertCount = this.healthAlerts.length;
    this.criticalCount = this.healthAlerts.filter((a) => a.severity === 'CRITICAL').length;
    this.recentReadings = (data?.recentTelemetry ?? [])
      .filter((record) => record.battery !== undefined || record.temperatureCelsius !== undefined)
      .slice(0, 12);
    this.lastUpdated = new Date();
    this.stale = false;
    this.cdr.markForCheck();
  }

  private markStale(): void {
    this.stale = true;
    this.cdr.markForCheck();
  }

  private loadCampaigns(): void {
    this.api.get<Array<{ status: string }>>('campaigns', undefined, { silent: true }).subscribe({
      next: (campaigns) => this.showCampaigns(campaigns),
      error: () => this.markCampaignsUnavailable(),
    });
  }

  private showCampaigns(campaigns: Array<{ status: string }>): void {
    this.activeCampaigns = (campaigns ?? []).filter((c) => c.status === 'ACTIVE').length;
    this.campaignsError = false;
    this.cdr.markForCheck();
  }

  private markCampaignsUnavailable(): void {
    this.campaignsError = true;
    this.cdr.markForCheck();
  }
}

function severityRank(severity: string): number {
  return severity === 'CRITICAL' ? 0 : severity === 'WARNING' ? 1 : 2;
}
