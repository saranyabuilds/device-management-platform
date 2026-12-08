import { ChangeDetectorRef, Component, inject, OnDestroy, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ApiService } from '../../core/http/api.service';
import { MaterialModule } from '../../shared/material/material.module';

@Component({
  imports: [CommonModule, MaterialModule],
  selector: 'app-dashboard-page',
  template: `
    <section class="page-header">
      <h1>Dashboard</h1>
      <p>Live fleet health and platform activity.</p>
    </section>

    <section class="metrics-grid">
      <article class="metric-card">
        <span>Online devices</span><strong>{{ summary?.onlineDeviceCount ?? 0 }}</strong>
      </article>
      <article class="metric-card">
        <span>Reporting devices</span><strong>{{ summary?.totalDevicesReporting ?? 0 }}</strong>
      </article>
      <article class="metric-card alert-card">
        <span>Active alerts</span><strong>{{ summary?.healthAlerts?.length ?? 0 }}</strong>
      </article>
    </section>

    <section class="dashboard-grid">
      <article class="surface-panel">
        <h2>Firmware distribution</h2>
        @if (firmwareDistribution.length) {
          @for (item of firmwareDistribution; track item.name) {
            <div class="distribution-row">
              <span>{{ item.name === 'unknown' ? 'Unknown' : 'v' + item.name }}</span
              ><strong>{{ item.count }}</strong>
            </div>
          }
        } @else {
          <p>No firmware telemetry received.</p>
        }
      </article>

      <article class="surface-panel">
        <h2>Health alerts</h2>
        @if (summary?.healthAlerts?.length) {
          @for (alert of summary!.healthAlerts; track alert.deviceId + alert.reason) {
            <div class="alert-row" [class.critical]="alert.severity === 'CRITICAL'">
              <strong>{{ alert.deviceId }}</strong
              ><span>{{ alert.reason }}</span>
            </div>
          }
        } @else {
          <p>No active health alerts.</p>
        }
      </article>

      <article class="surface-panel recent-panel">
        <h2>Recent telemetry</h2>
        @if (recentReadings.length) {
          @for (record of recentReadings; track record.id) {
            <div class="telemetry-row">
              <strong>{{ record.deviceId }}</strong>
              <span>Battery {{ record.battery ?? '-' }}%</span>
              <span>CPU {{ record.cpuUsagePercent ?? '-' }}%</span>
              <span>Temp {{ record.temperatureCelsius ?? '-' }}C</span>
              <time>{{ record.timestamp | date: 'mediumTime' }}</time>
            </div>
          }
        } @else {
          <p>No telemetry received.</p>
        }
      </article>
    </section>
  `,
  styles: [
    `
      .metrics-grid {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 16px;
      }
      .metric-card {
        border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 12px;
        padding: 20px;
        display: flex;
        flex-direction: column;
      }
      .metric-card strong {
        font-size: 32px;
      }
      .alert-card strong {
        color: #d32f2f;
      }
      .dashboard-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 16px;
        margin-top: 16px;
      }
      .surface-panel {
        padding: 16px;
      }
      .recent-panel {
        grid-column: 1 / -1;
      }
      .distribution-row,
      .telemetry-row,
      .alert-row {
        display: grid;
        grid-template-columns: 1fr auto;
        gap: 8px;
        padding: 8px 0;
        border-bottom: 1px solid rgba(0, 0, 0, 0.06);
      }
      .telemetry-row {
        grid-template-columns: 1fr repeat(3, auto) auto;
      }
      .alert-row.critical {
        color: #b71c1c;
      }
    `,
  ],
})
export class DashboardPageComponent implements OnInit, OnDestroy {
  private api = inject(ApiService);
  // The portal runs without Zone.js: after each refresh, tell Angular to re-render.
  private cdr = inject(ChangeDetectorRef);
  private timer: ReturnType<typeof setInterval> | null = null;

  summary: {
    onlineDeviceCount: number;
    totalDevicesReporting: number;
    firmwareDistribution: Record<string, number>;
    healthAlerts: Array<{ deviceId: string; severity: string; reason: string }>;
    recentTelemetry: Array<{
      id: string;
      deviceId: string;
      timestamp: string;
      battery?: number;
      cpuUsagePercent?: number;
      temperatureCelsius?: number;
    }>;
  } | null = null;

  firmwareDistribution: Array<{ name: string; count: number }> = [];
  /** Latest sensor readings (heartbeats carry no readings, so they are left out). */
  recentReadings: NonNullable<typeof this.summary>['recentTelemetry'] = [];

  ngOnInit(): void {
    this.loadSummary();
    this.timer = setInterval(() => this.loadSummary(), 5000);
  }

  ngOnDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private loadSummary(): void {
    this.api.get<typeof this.summary>(`telemetry/summary`).subscribe((data) => {
      this.summary = data;
      this.firmwareDistribution = Object.entries(data?.firmwareDistribution ?? {})
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count);
      this.recentReadings = (data?.recentTelemetry ?? [])
        .filter((record) => record.battery !== undefined || record.temperatureCelsius !== undefined)
        .slice(0, 12);
      this.cdr.markForCheck();
    });
  }
}
