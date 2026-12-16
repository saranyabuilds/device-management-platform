import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { RouterLink } from '@angular/router';
import { finalize } from 'rxjs';
import { AuthService } from '../../core/auth/auth.service';
import { ApiService } from '../../core/http/api.service';
import { NotificationService } from '../../core/notifications/notification.service';
import { MaterialModule } from '../../shared/material/material.module';
import {
  PageHeaderComponent,
  RelativeTimePipe,
  StatePanelComponent,
  StatusBadgeComponent,
} from '../../shared/ui';

export interface DeviceAlert {
  readonly id: string;
  readonly deviceId: string;
  readonly rule: string;
  readonly severity: 'WARNING' | 'CRITICAL';
  readonly reason: string;
  readonly value: number | null;
  readonly status: 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED';
  readonly openedAt: string;
  readonly acknowledgedAt: string | null;
  readonly acknowledgedBy: string | null;
  readonly resolvedAt: string | null;
  readonly resolvedBy: string | null;
  readonly note: string | null;
}

export const ALERT_STATUS_FILTERS = [
  { value: 'active', label: 'Active (open or acknowledged)' },
  { value: 'OPEN', label: 'Open' },
  { value: 'ACKNOWLEDGED', label: 'Acknowledged' },
  { value: 'RESOLVED', label: 'Resolved' },
  { value: 'all', label: 'All' },
] as const;

@Component({
  imports: [
    FormsModule,
    MaterialModule,
    MatProgressBarModule,
    PageHeaderComponent,
    RelativeTimePipe,
    RouterLink,
    StatePanelComponent,
    StatusBadgeComponent,
  ],
  selector: 'app-alerts-page',
  template: `
    <app-page-header
      title="Device Alerts"
      subtitle="Battery, temperature, CPU and memory alerts. They close themselves when readings return to normal."
      [breadcrumbs]="[{ label: 'Fleet' }, { label: 'Alerts' }]"
    />

    <section class="surface-panel">
      <form class="filters" (ngSubmit)="load()">
        <mat-form-field appearance="outline">
          <mat-label>Status</mat-label>
          <mat-select name="status" [ngModel]="status()" (ngModelChange)="setStatus($event)">
            @for (option of statusFilters; track option.value) {
              <mat-option [value]="option.value">{{ option.label }}</mat-option>
            }
          </mat-select>
        </mat-form-field>
        <mat-form-field appearance="outline">
          <mat-label>Device serial</mat-label>
          <input
            matInput
            name="deviceId"
            [ngModel]="deviceId()"
            (ngModelChange)="deviceId.set($event)"
          />
        </mat-form-field>
        <button mat-flat-button color="primary" type="submit" [disabled]="loading()">
          <mat-icon>search</mat-icon>
          <span>Show</span>
        </button>
        <button mat-button type="button" (click)="load()" [disabled]="loading()">
          <mat-icon>refresh</mat-icon>
          <span>Refresh</span>
        </button>
      </form>

      @if (loading()) {
        <mat-progress-bar mode="indeterminate" />
      }

      @if (failed()) {
        <app-state-panel
          kind="error"
          title="Alerts could not be loaded."
          message="Try again in a moment."
        />
      } @else if (alerts().length) {
        <ul class="alert-list">
          @for (alert of alerts(); track alert.id) {
            <li
              class="alert-row"
              [class.critical]="alert.severity === 'CRITICAL'"
              [attr.data-testid]="'alert-' + alert.id"
            >
              <app-status-badge [status]="alert.severity" />
              <div class="alert-text">
                <a class="mono" [routerLink]="['/devices', alert.deviceId]">{{ alert.deviceId }}</a>
                <span>
                  {{ alert.reason }}
                  @if (alert.value !== null) {
                    <span class="muted">(reading {{ alert.value }})</span>
                  }
                </span>
                <span class="muted">
                  Opened {{ alert.openedAt | relativeTime }}
                  @if (alert.acknowledgedBy) {
                    · acknowledged by {{ alert.acknowledgedBy }}
                  }
                  @if (alert.resolvedAt) {
                    · resolved {{ alert.resolvedAt | relativeTime }} by
                    {{
                      alert.resolvedBy === 'system'
                        ? 'the readings returning to normal'
                        : alert.resolvedBy
                    }}
                  }
                </span>
                @if (alert.note) {
                  <span class="note">{{ alert.note }}</span>
                }
              </div>
              <app-status-badge [status]="alert.status" />
              @if (canAct && alert.status !== 'RESOLVED') {
                <div class="actions">
                  @if (alert.status === 'OPEN') {
                    <button
                      mat-button
                      type="button"
                      [disabled]="busyId() === alert.id"
                      (click)="acknowledge(alert)"
                      [attr.data-testid]="'acknowledge-' + alert.id"
                    >
                      Acknowledge
                    </button>
                  }
                  <button
                    mat-button
                    type="button"
                    [disabled]="busyId() === alert.id"
                    (click)="resolve(alert)"
                    [attr.data-testid]="'resolve-' + alert.id"
                  >
                    Resolve
                  </button>
                </div>
              }
            </li>
          }
        </ul>
      } @else if (!loading()) {
        <app-state-panel
          kind="info"
          icon="check_circle"
          title="No alerts match."
          message="Alerts open when a device's readings cross a threshold."
        />
      }
    </section>
  `,
  styles: [
    `
      .filters {
        display: flex;
        flex-wrap: wrap;
        gap: 8px 12px;
        align-items: baseline;
      }
      .alert-list {
        list-style: none;
        margin: 0;
        padding: 0;
      }
      .alert-row {
        display: grid;
        grid-template-columns: auto 1fr auto auto;
        gap: 12px;
        align-items: center;
        padding: 12px 0;
        border-bottom: 1px solid var(--app-border-color);
      }
      .alert-text {
        display: grid;
        gap: 2px;
      }
      .muted {
        color: var(--app-text-muted);
        font-size: 0.8125rem;
      }
      .note {
        font-style: italic;
      }
      .mono {
        font-family: 'JetBrains Mono', 'SFMono-Regular', Menlo, Consolas, monospace;
      }
      .actions {
        display: flex;
        gap: 4px;
      }
    `,
  ],
})
export class AlertsPageComponent implements OnInit {
  private readonly api = inject(ApiService);
  private readonly notifications = inject(NotificationService);
  /** Acknowledging and resolving need DEVICE_WRITE; reading needs TELEMETRY_READ. */
  readonly canAct = inject(AuthService).hasPermission('DEVICE_WRITE');
  readonly statusFilters = ALERT_STATUS_FILTERS;
  readonly status = signal<string>('active');
  readonly deviceId = signal('');
  readonly alerts = signal<DeviceAlert[]>([]);
  readonly loading = signal(false);
  readonly failed = signal(false);
  readonly busyId = signal<string | null>(null);

  ngOnInit(): void {
    this.load();
  }

  setStatus(status: string): void {
    this.status.set(status);
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.failed.set(false);
    const deviceId = this.deviceId().trim().toUpperCase();
    this.api
      .get<DeviceAlert[]>('telemetry/alerts', {
        status: this.status(),
        ...(deviceId ? { deviceId } : {}),
        limit: 200,
      })
      .pipe(finalize(() => this.loading.set(false)))
      .subscribe({
        next: (alerts) => this.alerts.set(alerts ?? []),
        error: () => this.failed.set(true),
      });
  }

  acknowledge(alert: DeviceAlert): void {
    this.act(alert, 'acknowledge', 'Alert acknowledged.');
  }

  resolve(alert: DeviceAlert): void {
    this.act(alert, 'resolve', 'Alert resolved.');
  }

  private act(alert: DeviceAlert, action: 'acknowledge' | 'resolve', done: string): void {
    this.busyId.set(alert.id);
    this.api
      .post<Record<string, never>, DeviceAlert>(`telemetry/alerts/${alert.id}/${action}`, {})
      .pipe(finalize(() => this.busyId.set(null)))
      .subscribe({
        next: (updated) => {
          this.notifications.showInfo(done);
          const keep =
            this.status() === 'all' ||
            this.status() === updated.status ||
            (this.status() === 'active' && updated.status !== 'RESOLVED');
          this.alerts.update((alerts) =>
            keep
              ? alerts.map((candidate) => (candidate.id === updated.id ? updated : candidate))
              : alerts.filter((candidate) => candidate.id !== updated.id),
          );
        },
        error: (error: HttpErrorResponse) =>
          this.notifications.showError(
            (error.error as { message?: string } | undefined)?.message ??
              `Unable to ${action} the alert.`,
          ),
      });
  }
}
