import { AsyncPipe, DatePipe } from '@angular/common';
import { Component, inject, OnInit } from '@angular/core';
import { MatTooltipModule } from '@angular/material/tooltip';
import { ActivatedRoute } from '@angular/router';
import { BehaviorSubject, finalize } from 'rxjs';
import { ApiService } from '../../core/http/api.service';
import { NotificationService } from '../../core/notifications/notification.service';
import { MaterialModule } from '../../shared/material/material.module';
import {
  PageHeaderComponent,
  RelativeTimePipe,
  StatePanelComponent,
  UtcPipe,
  StatusBadgeComponent,
} from '../../shared/ui';

interface DeviceResponse {
  readonly id: string;
  readonly serialNumber: string;
  readonly deviceModel: string;
  readonly firmwareVersion: string;
  readonly customerId: string;
  readonly status: string;
  readonly registrationStatus: string;
  readonly onboardingStatus: string;
  readonly certificateStatus: string;
  readonly connectivityStatus: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface DeviceHealthIndicatorResponse {
  readonly name: string;
  readonly state: 'HEALTHY' | 'WARNING' | 'CRITICAL' | 'UNKNOWN';
  readonly summary: string;
}

interface DeviceFirmwareHistoryResponse {
  readonly firmwareVersion: string;
  readonly updatedAt: string;
  readonly updateSource: string;
  readonly status: string;
  readonly failureReason: string | null;
}

interface DeviceEventResponse {
  readonly timestamp: string;
  readonly eventType: string;
  readonly severity: string;
  readonly source: string;
  readonly message: string;
  readonly correlationId: string | null;
  readonly traceId: string | null;
}

interface DeviceProfileResponse {
  readonly device: DeviceResponse;
  readonly lastSeenAt: string | null;
  readonly healthIndicators: readonly DeviceHealthIndicatorResponse[];
  readonly firmwareHistory: readonly DeviceFirmwareHistoryResponse[];
  readonly eventTimeline: readonly DeviceEventResponse[];
}

interface DeviceProfileViewModel {
  readonly profile: DeviceProfileResponse | null;
  readonly loading: boolean;
  readonly error: boolean;
}

@Component({
  imports: [
    AsyncPipe,
    DatePipe,
    MaterialModule,
    MatTooltipModule,
    PageHeaderComponent,
    RelativeTimePipe,
    StatePanelComponent,
    StatusBadgeComponent,
    UtcPipe,
  ],
  selector: 'app-device-profile-page',
  styles: `
    .profile-grid {
      display: grid;
      gap: 16px;
      grid-template-columns: minmax(0, 1fr) minmax(300px, 0.45fr);
      align-items: start;
    }

    .profile-grid + .profile-grid {
      margin-top: 16px;
    }

    .profile-grid .surface-panel + .surface-panel {
      margin-top: 0;
    }

    .detail-grid {
      display: grid;
      gap: 16px 24px;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      margin: 0;
    }

    .detail-item {
      display: grid;
      gap: 4px;
      min-width: 0;
    }

    .detail-item dd {
      margin: 0;
      overflow-wrap: anywhere;
    }

    .detail-label {
      color: var(--app-text-muted);
      font-size: 0.6875rem;
      font-weight: 600;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }

    .health-list,
    .firmware-list,
    .timeline-list {
      margin: 0;
      padding: 0;
      list-style: none;
    }

    .health-row {
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 4px 12px;
      padding: 12px 0;
      border-top: 1px solid var(--app-border-color);
    }

    .health-row:first-child {
      padding-top: 0;
      border-top: 0;
    }

    .health-row p {
      grid-column: 1 / -1;
      margin: 0;
      font-size: 0.8125rem;
    }

    .timeline-row {
      position: relative;
      display: grid;
      gap: 2px;
      padding: 0 0 18px 24px;
    }

    .timeline-row::before {
      position: absolute;
      top: 14px;
      bottom: 0;
      left: 5px;
      width: 2px;
      background: var(--app-border-color);
      content: '';
    }

    .timeline-row:last-child::before {
      display: none;
    }

    .timeline-dot {
      position: absolute;
      top: 4px;
      left: 0;
      width: 12px;
      height: 12px;
      border: 2px solid var(--app-surface);
      border-radius: 50%;
      background: var(--app-info-dot);
      box-shadow: 0 0 0 1px var(--app-border-strong);
    }

    .timeline-dot[data-severity='WARNING'] {
      background: var(--app-warning-dot);
    }

    .timeline-dot[data-severity='ERROR'],
    .timeline-dot[data-severity='CRITICAL'] {
      background: var(--app-danger-dot);
    }

    .timeline-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }

    .timeline-head time {
      margin-left: auto;
      color: var(--app-text-subtle);
      font-size: 0.75rem;
    }

    .timeline-row p {
      margin: 0;
    }

    .timeline-meta {
      color: var(--app-text-subtle);
      font-size: 0.75rem;
    }

    .firmware-row {
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 4px 12px;
      padding: 12px 0;
      border-top: 1px solid var(--app-border-color);
    }

    .firmware-row:first-child {
      padding-top: 0;
      border-top: 0;
    }

    .firmware-row .muted {
      grid-column: 1 / -1;
      margin: 0;
      font-size: 0.8125rem;
    }

    .failure {
      color: var(--app-danger-fg) !important;
    }

    @media (max-width: 1100px) {
      .detail-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }

    @media (max-width: 900px) {
      .profile-grid,
      .detail-grid {
        grid-template-columns: 1fr;
      }
    }
  `,
  template: `
    @if (vm$ | async; as vm) {
      <app-page-header
        [title]="vm.profile?.device?.serialNumber ?? serialNumber ?? 'Device'"
        [subtitle]="
          vm.profile
            ? vm.profile.device.deviceModel + ' · ' + vm.profile.device.customerId
            : 'Device profile'
        "
        [breadcrumbs]="[
          { label: 'Fleet' },
          { label: 'Devices', route: '/devices' },
          { label: vm.profile?.device?.serialNumber ?? serialNumber ?? 'Device' },
        ]"
      >
        @if (vm.profile) {
          <app-status-badge [status]="vm.profile.device.connectivityStatus" />
          <app-status-badge [status]="vm.profile.device.status" />
        }
        <button mat-stroked-button type="button" (click)="loadProfile()" [disabled]="vm.loading">
          <mat-icon>refresh</mat-icon>
          <span>Refresh</span>
        </button>
      </app-page-header>

      @if (vm.loading) {
        <section class="surface-panel">
          <app-state-panel kind="loading" title="Loading profile" />
        </section>
      } @else if (vm.error || !vm.profile) {
        <section class="surface-panel">
          <app-state-panel
            kind="error"
            title="Unable to load device profile."
            message="The device may not exist, or the device service did not respond."
          >
            <button mat-stroked-button type="button" (click)="loadProfile()">Retry</button>
          </app-state-panel>
        </section>
      } @else {
        <section class="profile-grid">
          <div class="surface-panel">
            <header class="panel-header"><h2>Device details</h2></header>
            <dl class="detail-grid">
              <div class="detail-item">
                <dt class="detail-label">Device ID</dt>
                <dd class="mono">{{ vm.profile.device.id }}</dd>
              </div>
              <div class="detail-item">
                <dt class="detail-label">Firmware</dt>
                <dd class="mono">{{ vm.profile.device.firmwareVersion }}</dd>
              </div>
              <div class="detail-item">
                <dt class="detail-label">Owner</dt>
                <dd>{{ vm.profile.device.customerId }}</dd>
              </div>
              <div class="detail-item">
                <dt class="detail-label">Device status</dt>
                <dd><app-status-badge [status]="vm.profile.device.status" /></dd>
              </div>
              <div class="detail-item">
                <dt class="detail-label">Connectivity</dt>
                <dd><app-status-badge [status]="vm.profile.device.connectivityStatus" /></dd>
              </div>
              <div class="detail-item">
                <dt class="detail-label">Registration</dt>
                <dd><app-status-badge [status]="vm.profile.device.registrationStatus" /></dd>
              </div>
              <div class="detail-item">
                <dt class="detail-label">Onboarding</dt>
                <dd><app-status-badge [status]="vm.profile.device.onboardingStatus" /></dd>
              </div>
              <div class="detail-item">
                <dt class="detail-label">Certificate</dt>
                <dd><app-status-badge [status]="vm.profile.device.certificateStatus" /></dd>
              </div>
              <div class="detail-item">
                <dt class="detail-label">Last seen</dt>
                <dd [matTooltip]="(vm.profile.lastSeenAt | utc | date: 'medium') ?? ''">
                  {{ vm.profile.lastSeenAt ? (vm.profile.lastSeenAt | relativeTime) : 'Never' }}
                </dd>
              </div>
              <div class="detail-item">
                <dt class="detail-label">Created</dt>
                <dd>{{ vm.profile.device.createdAt | utc | date: 'medium' }}</dd>
              </div>
              <div class="detail-item">
                <dt class="detail-label">Updated</dt>
                <dd>{{ vm.profile.device.updatedAt | utc | date: 'medium' }}</dd>
              </div>
            </dl>
          </div>

          <aside class="surface-panel">
            <header class="panel-header"><h2>Health</h2></header>
            <ul class="health-list">
              @for (indicator of vm.profile.healthIndicators; track indicator.name) {
                <li class="health-row">
                  <strong>{{ indicator.name }}</strong>
                  <app-status-badge [status]="indicator.state" />
                  <p class="muted">{{ indicator.summary }}</p>
                </li>
              } @empty {
                <li class="muted">No health indicators reported.</li>
              }
            </ul>
          </aside>
        </section>

        <section class="profile-grid">
          <div class="surface-panel">
            <header class="panel-header"><h2>Event timeline</h2></header>
            <ol class="timeline-list">
              @for (event of vm.profile.eventTimeline; track event.eventType + event.timestamp) {
                <li class="timeline-row">
                  <span
                    class="timeline-dot"
                    [attr.data-severity]="event.severity"
                    aria-hidden="true"
                  ></span>
                  <div class="timeline-head">
                    <strong class="mono">{{ event.eventType }}</strong>
                    <app-status-badge [status]="event.severity" />
                    <time [attr.datetime]="event.timestamp">{{
                      event.timestamp | utc | date: 'medium'
                    }}</time>
                  </div>
                  <p>{{ event.message }}</p>
                  <span class="timeline-meta">
                    {{ event.source }}
                    @if (event.correlationId || event.traceId) {
                      · <span class="mono">{{ event.correlationId || event.traceId }}</span>
                    }
                  </span>
                </li>
              } @empty {
                <li class="muted">No device events found.</li>
              }
            </ol>
          </div>

          <aside class="surface-panel">
            <header class="panel-header"><h2>Firmware history</h2></header>
            <ul class="firmware-list">
              @for (
                firmware of vm.profile.firmwareHistory;
                track firmware.firmwareVersion + firmware.updatedAt
              ) {
                <li class="firmware-row">
                  <strong class="mono">{{ firmware.firmwareVersion }}</strong>
                  <app-status-badge [status]="firmware.status" />
                  <span class="muted"
                    >{{ firmware.updateSource }} ·
                    {{ firmware.updatedAt | utc | date: 'medium' }}</span
                  >
                  @if (firmware.failureReason) {
                    <p class="muted failure">{{ firmware.failureReason }}</p>
                  }
                </li>
              } @empty {
                <li class="muted">No firmware history found.</li>
              }
            </ul>
          </aside>
        </section>
      }
    }
  `,
})
export class DeviceProfilePageComponent implements OnInit {
  private readonly api = inject(ApiService);
  private readonly notifications = inject(NotificationService);
  private readonly route = inject(ActivatedRoute);
  private readonly vmSubject = new BehaviorSubject<DeviceProfileViewModel>({
    profile: null,
    loading: true,
    error: false,
  });

  readonly vm$ = this.vmSubject.asObservable();
  /** From the address, so the header has a title while the profile loads or if it fails. */
  readonly serialNumber = this.route.snapshot.paramMap.get('serialNumber');

  ngOnInit(): void {
    this.loadProfile();
  }

  loadProfile(): void {
    const serialNumber = this.route.snapshot.paramMap.get('serialNumber');
    if (!serialNumber) {
      this.vmSubject.next({ profile: null, loading: false, error: true });
      return;
    }

    this.vmSubject.next({ ...this.vmSubject.value, loading: true, error: false });
    this.api
      .get<DeviceProfileResponse>(`/devices/${encodeURIComponent(serialNumber)}/profile`)
      .pipe(finalize(() => this.vmSubject.next({ ...this.vmSubject.value, loading: false })))
      .subscribe({
        next: (profile) => this.vmSubject.next({ profile, loading: false, error: false }),
        error: () => {
          this.vmSubject.next({ profile: null, loading: false, error: true });
          this.notifications.showError('Unable to load device profile.');
        },
      });
  }
}
