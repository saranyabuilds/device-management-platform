import { AsyncPipe, DatePipe, JsonPipe } from '@angular/common';
import { HttpResponse } from '@angular/common/http';
import { Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatPaginatorModule, PageEvent } from '@angular/material/paginator';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatTooltipModule } from '@angular/material/tooltip';
import { RouterLink } from '@angular/router';
import { BehaviorSubject, finalize } from 'rxjs';
import { ApiQueryParams, ApiService } from '../../core/http/api.service';
import { NotificationService } from '../../core/notifications/notification.service';
import { MaterialModule } from '../../shared/material/material.module';
import {
  humanizeStatus,
  PageHeaderComponent,
  RelativeTimePipe,
  StatePanelComponent,
  StatusBadgeComponent,
  StatusTone,
  UtcPipe,
} from '../../shared/ui';

export interface AuditEvent {
  readonly id: string;
  readonly occurredAt: string;
  readonly actor: string;
  readonly actorName: string | null;
  readonly ipAddress: string | null;
  readonly source: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly resourceName: string | null;
  readonly details: Record<string, unknown>;
}

interface AuditPage {
  readonly items: readonly AuditEvent[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
}

interface AuditFilterOptions {
  readonly sources: readonly string[];
  readonly actions: readonly string[];
  readonly actors: readonly string[];
}

export interface AuditFilters {
  /** yyyy-mm-dd from the date inputs, in the browser's time zone. */
  readonly from: string;
  readonly to: string;
  readonly source: string;
  readonly action: string;
  readonly actor: string;
  readonly search: string;
}

interface AuditViewModel {
  readonly items: readonly AuditEvent[];
  readonly filters: AuditFilters;
  readonly options: AuditFilterOptions;
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  readonly loading: boolean;
  readonly error: 'none' | 'failed' | 'forbidden';
  readonly expandedId: string | null;
}

const EMPTY_FILTERS: AuditFilters = {
  from: '',
  to: '',
  source: '',
  action: '',
  actor: '',
  search: '',
};

const SOURCE_LABELS: Record<string, string> = {
  firmware: 'Firmware',
  campaign: 'OTA campaign',
  'signing-key': 'Signing key',
  access: 'Users and sign-in',
  device: 'Device registry',
  audit: 'Audit log',
};

const ACTION_TONES: Record<string, StatusTone> = {
  APPROVE: 'success',
  APPROVED: 'success',
  COMPLETED: 'success',
  ROLLBACK_COMPLETED: 'success',
  UPLOAD: 'info',
  CREATED: 'info',
  STARTED: 'info',
  STAGE_STARTED: 'info',
  STAGE_COMPLETED: 'info',
  RESUMED: 'info',
  EXPORTED: 'info',
  PAUSED: 'warning',
  KEY_ROTATED: 'warning',
  ROLLBACK_STARTED: 'warning',
  DEVICE_RETRIED: 'warning',
  UPDATED: 'warning',
  LOGIN: 'info',
  REGISTERED: 'info',
  CERTIFICATE_ISSUED: 'info',
  USER_CREATED: 'info',
  USER_ACTIVATED: 'info',
  ROLE_CREATED: 'info',
  ROLE_ACTIVATED: 'info',
  LOGIN_FAILED: 'warning',
  PASSWORD_CHANGED: 'warning',
  PASSWORD_RESET: 'warning',
  USER_UPDATED: 'warning',
  USER_ROLES_CHANGED: 'warning',
  ROLE_UPDATED: 'warning',
  CERTIFICATE_REVOKED: 'danger',
  USER_DEACTIVATED: 'danger',
  ROLE_DEACTIVATED: 'danger',
  DELETE: 'danger',
  DELETED: 'danger',
  CANCELLED: 'danger',
  ROLLBACK_FAILED: 'danger',
};

/** Turns a yyyy-mm-dd date input into the start or end of that day, as an ISO time. */
export function dayBoundary(date: string, edge: 'start' | 'end'): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const local = new Date(`${date}T${edge === 'start' ? '00:00:00.000' : '23:59:59.999'}`);
  return Number.isNaN(local.getTime()) ? null : local.toISOString();
}

@Component({
  imports: [
    AsyncPipe,
    DatePipe,
    FormsModule,
    JsonPipe,
    MaterialModule,
    MatPaginatorModule,
    MatProgressBarModule,
    MatTooltipModule,
    PageHeaderComponent,
    RelativeTimePipe,
    RouterLink,
    StatePanelComponent,
    StatusBadgeComponent,
    UtcPipe,
  ],
  selector: 'app-audit-logs-page',
  styles: `
    .audit-toolbar {
      align-items: center;
      display: grid;
      gap: 12px;
      grid-template-columns: repeat(2, minmax(140px, 0.8fr)) repeat(3, minmax(150px, 1fr)) minmax(
          200px,
          1.4fr
        );
    }

    .audit-toolbar mat-form-field {
      width: 100%;
    }

    .audit-actions {
      display: flex;
      gap: 8px;
      grid-column: 1 / -1;
      justify-content: flex-end;
    }

    .audit-panel {
      position: relative;
    }

    .loading-bar {
      position: absolute;
      top: 0;
      right: 0;
      left: 0;
      z-index: 2;
    }

    .audit-table {
      min-width: 980px;
    }

    .audit-table tbody tr.event-row {
      cursor: pointer;
    }

    .audit-table tbody tr.event-row:hover {
      background: var(--app-surface-muted);
    }

    .time-cell {
      white-space: nowrap;
    }

    .secondary {
      color: var(--app-text-muted);
      display: block;
      font-size: 0.75rem;
    }

    .resource-type {
      color: var(--app-text-muted);
      font-size: 0.75rem;
    }

    .details-row td {
      background: var(--app-surface-muted);
    }

    .details-grid {
      display: grid;
      gap: 8px 16px;
      grid-template-columns: 140px 1fr;
      margin: 0;
    }

    .details-grid dt {
      color: var(--app-text-muted);
      font-size: 0.8125rem;
    }

    .details-grid dd {
      margin: 0;
      overflow-wrap: anywhere;
    }

    .details-grid pre {
      font-size: 0.75rem;
      margin: 0;
      white-space: pre-wrap;
    }

    .visually-hidden {
      clip: rect(0 0 0 0);
      height: 1px;
      overflow: hidden;
      position: absolute;
      white-space: nowrap;
      width: 1px;
    }

    .expand-icon {
      color: var(--app-text-muted);
      vertical-align: middle;
    }

    .audit-footer {
      align-items: center;
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      justify-content: space-between;
      padding: 4px 8px 4px 20px !important;
    }

    .result-count {
      color: var(--app-text-muted);
      font-size: 0.8125rem;
    }

    @media (max-width: 1200px) {
      .audit-toolbar {
        grid-template-columns: repeat(3, 1fr);
      }
    }

    @media (max-width: 700px) {
      .audit-toolbar {
        grid-template-columns: 1fr;
      }

      .audit-footer {
        align-items: stretch;
        flex-direction: column;
      }
    }
  `,
  template: `
    @if (vm$ | async; as vm) {
      <app-page-header
        title="Audit Logs"
        subtitle="Who changed firmware, campaigns and signing keys, and when. Entries cannot be edited or deleted."
        [breadcrumbs]="[{ label: 'Administration' }, { label: 'Audit Logs' }]"
      >
        <button mat-stroked-button type="button" (click)="load()" [disabled]="vm.loading">
          <mat-icon>refresh</mat-icon>
          <span>Refresh</span>
        </button>
        <button
          mat-flat-button
          type="button"
          (click)="exportCsv()"
          [disabled]="vm.loading || exporting || vm.total === 0"
        >
          <mat-icon>download</mat-icon>
          <span>{{ exporting ? 'Exporting…' : 'Export CSV' }}</span>
        </button>
      </app-page-header>

      <section class="surface-panel surface-panel--flush audit-panel">
        @if (vm.loading && vm.items.length) {
          <mat-progress-bar class="loading-bar" mode="indeterminate" />
        }

        <form class="panel-toolbar audit-toolbar" (ngSubmit)="applyFilters()">
          <mat-form-field appearance="outline" subscriptSizing="dynamic">
            <mat-label>From</mat-label>
            <input
              matInput
              type="date"
              name="from"
              [max]="vm.filters.to || null"
              [ngModel]="vm.filters.from"
              (ngModelChange)="updateFilters({ from: $event ?? '' })"
            />
          </mat-form-field>

          <mat-form-field appearance="outline" subscriptSizing="dynamic">
            <mat-label>To</mat-label>
            <input
              matInput
              type="date"
              name="to"
              [min]="vm.filters.from || null"
              [ngModel]="vm.filters.to"
              (ngModelChange)="updateFilters({ to: $event ?? '' })"
            />
          </mat-form-field>

          <mat-form-field appearance="outline" subscriptSizing="dynamic">
            <mat-label>Area</mat-label>
            <mat-select
              name="source"
              [ngModel]="vm.filters.source"
              (ngModelChange)="selectAndApply({ source: $event ?? '' })"
            >
              <mat-option value="">All areas</mat-option>
              @for (source of vm.options.sources; track source) {
                <mat-option [value]="source">{{ sourceLabel(source) }}</mat-option>
              }
            </mat-select>
          </mat-form-field>

          <mat-form-field appearance="outline" subscriptSizing="dynamic">
            <mat-label>Action</mat-label>
            <mat-select
              name="action"
              [ngModel]="vm.filters.action"
              (ngModelChange)="selectAndApply({ action: $event ?? '' })"
            >
              <mat-option value="">All actions</mat-option>
              @for (action of vm.options.actions; track action) {
                <mat-option [value]="action">{{ actionLabel(action) }}</mat-option>
              }
            </mat-select>
          </mat-form-field>

          <mat-form-field appearance="outline" subscriptSizing="dynamic">
            <mat-label>User</mat-label>
            <mat-select
              name="actor"
              [ngModel]="vm.filters.actor"
              (ngModelChange)="selectAndApply({ actor: $event ?? '' })"
            >
              <mat-option value="">All users</mat-option>
              @for (actor of vm.options.actors; track actor) {
                <mat-option [value]="actor">{{ actor }}</mat-option>
              }
            </mat-select>
          </mat-form-field>

          <mat-form-field appearance="outline" subscriptSizing="dynamic">
            <mat-label>Search</mat-label>
            <mat-icon matPrefix>search</mat-icon>
            <input
              matInput
              name="search"
              placeholder="Campaign, firmware, ID or detail"
              [ngModel]="vm.filters.search"
              (ngModelChange)="updateFilters({ search: $event })"
            />
          </mat-form-field>

          <div class="audit-actions">
            <button
              mat-button
              type="button"
              (click)="resetFilters()"
              [disabled]="vm.loading || !hasFilters(vm.filters)"
            >
              Clear
            </button>
            <button mat-flat-button type="submit" [disabled]="vm.loading">
              <mat-icon>filter_list</mat-icon>
              <span>Apply filters</span>
            </button>
          </div>
        </form>

        @if (vm.loading && !vm.items.length) {
          <app-state-panel kind="loading" title="Loading audit log" />
        } @else if (vm.error === 'forbidden') {
          <app-state-panel
            kind="error"
            icon="lock"
            title="You do not have access to the audit log."
            message="The Audit read permission is needed. Ask a Super Admin to add it to your role."
          />
        } @else if (vm.error === 'failed') {
          <app-state-panel
            kind="error"
            title="Unable to load the audit log."
            message="The firmware service did not respond. Check your connection and try again."
          >
            <button mat-stroked-button type="button" (click)="load()">Retry</button>
          </app-state-panel>
        } @else if (vm.items.length === 0) {
          <app-state-panel
            icon="fact_check"
            title="No audit entries found."
            [message]="
              hasFilters(vm.filters)
                ? 'No entry matches these filters.'
                : 'Entries appear here when firmware, campaigns or signing keys change.'
            "
          >
            @if (hasFilters(vm.filters)) {
              <button mat-stroked-button type="button" (click)="resetFilters()">
                Reset filters
              </button>
            }
          </app-state-panel>
        } @else {
          <div class="table-scroll">
            <table class="data-table audit-table">
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">User</th>
                  <th scope="col">Action</th>
                  <th scope="col">Area</th>
                  <th scope="col">Resource</th>
                  <th scope="col">Summary</th>
                  <th scope="col"><span class="visually-hidden">Details</span></th>
                </tr>
              </thead>
              <tbody>
                @for (event of vm.items; track event.id) {
                  <tr
                    class="event-row"
                    tabindex="0"
                    [attr.aria-expanded]="vm.expandedId === event.id"
                    (click)="toggle(event.id)"
                    (keydown.enter)="toggle(event.id)"
                    (keydown.space)="$event.preventDefault(); toggle(event.id)"
                  >
                    <td class="time-cell">
                      <span>{{ event.occurredAt | utc | date: 'MMM d, y, HH:mm:ss' }}</span>
                      <span class="secondary">{{ event.occurredAt | relativeTime }}</span>
                    </td>
                    <td>
                      <span>{{ event.actorName || event.actor }}</span>
                      @if (event.actorName) {
                        <span class="secondary">{{ event.actor }}</span>
                      }
                    </td>
                    <td>
                      <app-status-badge
                        [status]="event.action"
                        [label]="actionLabel(event.action)"
                        [tone]="actionTone(event.action)"
                      />
                    </td>
                    <td>{{ sourceLabel(event.source) }}</td>
                    <td>
                      @if (resourceLink(event); as link) {
                        <a [routerLink]="link" (click)="$event.stopPropagation()">{{
                          event.resourceName || event.resourceId
                        }}</a>
                      } @else {
                        <span>{{ event.resourceName || event.resourceId }}</span>
                      }
                    </td>
                    <td>{{ summary(event) }}</td>
                    <td>
                      <mat-icon class="expand-icon">{{
                        vm.expandedId === event.id ? 'expand_less' : 'expand_more'
                      }}</mat-icon>
                    </td>
                  </tr>
                  @if (vm.expandedId === event.id) {
                    <tr class="details-row">
                      <td colspan="7">
                        <dl class="details-grid">
                          <dt>Time (UTC)</dt>
                          <dd class="mono">{{ event.occurredAt }}</dd>
                          <dt>User</dt>
                          <dd>
                            {{ event.actor }}
                            @if (event.actorName) {
                              ({{ event.actorName }})
                            }
                          </dd>
                          <dt>IP address</dt>
                          <dd class="mono">{{ event.ipAddress || 'Not recorded' }}</dd>
                          <dt>Resource</dt>
                          <dd>
                            <span class="resource-type">{{ event.resourceType }}</span>
                            <span class="mono"> {{ event.resourceId }}</span>
                          </dd>
                          <dt>Entry ID</dt>
                          <dd class="mono">{{ event.id }}</dd>
                          <dt>Details</dt>
                          <dd>
                            <pre class="mono">{{ event.details | json }}</pre>
                          </dd>
                        </dl>
                      </td>
                    </tr>
                  }
                }
              </tbody>
            </table>
          </div>
        }

        <div class="panel-footer audit-footer">
          <span class="result-count num">
            Showing {{ vm.items.length }} of {{ vm.total }} entries
          </span>
          <mat-paginator
            [length]="vm.total"
            [pageIndex]="vm.page"
            [pageSize]="vm.pageSize"
            [pageSizeOptions]="pageSizeOptions"
            [disabled]="vm.loading"
            showFirstLastButtons
            aria-label="Audit log pages"
            (page)="onPage($event)"
          />
        </div>
      </section>
    }
  `,
})
export class AuditLogsPageComponent implements OnInit {
  private readonly api = inject(ApiService);
  private readonly notifications = inject(NotificationService);
  protected readonly pageSizeOptions = [25, 50, 100, 200];
  protected exporting = false;
  private readonly vmSubject = new BehaviorSubject<AuditViewModel>({
    items: [],
    filters: EMPTY_FILTERS,
    options: { sources: Object.keys(SOURCE_LABELS), actions: [], actors: [] },
    page: 0,
    pageSize: 25,
    total: 0,
    loading: true,
    error: 'none',
    expandedId: null,
  });

  readonly vm$ = this.vmSubject.asObservable();

  ngOnInit(): void {
    this.loadFilterOptions();
    this.load(0);
  }

  load(page = this.vmSubject.value.page): void {
    const current = this.vmSubject.value;
    this.vmSubject.next({ ...current, page, loading: true, error: 'none' });
    this.api
      .get<AuditPage>('audit-logs', { ...this.filterParams(), page, pageSize: current.pageSize })
      .pipe(finalize(() => this.patch({ loading: false })))
      .subscribe({
        next: (response) =>
          this.patch({
            items: response.items,
            total: response.total,
            page: response.page,
            pageSize: response.pageSize,
            expandedId: null,
          }),
        error: (error: { status?: number }) =>
          this.patch({
            items: [],
            total: 0,
            error: error?.status === 403 ? 'forbidden' : 'failed',
          }),
      });
  }

  updateFilters(update: Partial<AuditFilters>): void {
    this.patch({ filters: { ...this.vmSubject.value.filters, ...update } });
  }

  /** Drop-down filters apply as soon as a value is picked. */
  selectAndApply(update: Partial<AuditFilters>): void {
    this.updateFilters(update);
    this.load(0);
  }

  applyFilters(): void {
    this.load(0);
  }

  resetFilters(): void {
    this.patch({ filters: EMPTY_FILTERS });
    this.load(0);
  }

  hasFilters(filters: AuditFilters): boolean {
    return Object.values(filters).some((value) => value.trim() !== '');
  }

  onPage(event: PageEvent): void {
    if (event.pageSize !== this.vmSubject.value.pageSize) {
      this.patch({ pageSize: event.pageSize });
      this.load(0);
    } else {
      this.load(event.pageIndex);
    }
  }

  toggle(id: string): void {
    this.patch({ expandedId: this.vmSubject.value.expandedId === id ? null : id });
  }

  exportCsv(): void {
    this.exporting = true;
    this.api
      .downloadWithHeaders('audit-logs/export', this.filterParams())
      .pipe(finalize(() => (this.exporting = false)))
      .subscribe({
        next: (response) => this.saveCsv(response),
        error: () => this.notifications.showError('Unable to export the audit log.'),
      });
  }

  sourceLabel(source: string): string {
    return SOURCE_LABELS[source] ?? humanizeStatus(source);
  }

  actionLabel(action: string): string {
    return humanizeStatus(action);
  }

  actionTone(action: string): StatusTone {
    return ACTION_TONES[action] ?? 'neutral';
  }

  /** Campaigns open their detail page; firmware opens the firmware list. Deleted ones do not. */
  resourceLink(event: AuditEvent): string[] | null {
    if (event.action === 'DELETE' || event.action === 'DELETED') return null;
    if (event.resourceType === 'campaign') return ['/ota-updates', event.resourceId];
    if (event.resourceType === 'firmware') return ['/firmware'];
    return null;
  }

  /** One line about what happened, from the details each kind of entry carries. */
  summary(event: AuditEvent): string {
    const d = event.details ?? {};
    const text = (key: string) => (d[key] === undefined || d[key] === null ? '' : String(d[key]));
    switch (event.action) {
      case 'UPLOAD':
        return `Version ${text('version')} uploaded${d['fileSizeBytes'] ? ` (${formatBytes(Number(d['fileSizeBytes']))})` : ''}`;
      case 'APPROVE':
        return `Version ${text('version')} approved for release`;
      case 'DOWNLOAD':
        return 'Download link issued';
      case 'DELETE':
        return `Version ${text('version')} deleted`;
      case 'CREATED':
        return d['version'] ? `Campaign created for version ${text('version')}` : 'Created';
      case 'APPROVED':
        return 'Rollout approved';
      case 'STARTED':
        return d['approved']
          ? 'Rollout approved'
          : `Rollout started for ${text('targetDevices') || '?'} devices`;
      case 'STAGE_STARTED':
        return `Stage "${text('stage')}" started on ${text('devices')} devices`;
      case 'STAGE_COMPLETED':
        return `Stage "${text('stage')}" finished: ${text('succeeded')}/${text('devices')} updated`;
      case 'PAUSED':
        if (d['cancelled']) return 'Campaign cancelled';
        if (d['automatic'])
          return `Paused automatically at ${Number(d['failureRate']).toFixed(0)}% failures`;
        if (d['stageGate']) return `Waiting for approval to start "${text('nextStage')}"`;
        return 'Paused by an operator';
      case 'CANCELLED':
        return d['reason'] ? `Cancelled: ${text('reason')}` : 'Cancelled';
      case 'COMPLETED':
        return `${text('succeeded')}/${text('total')} devices updated`;
      case 'DELETED':
        return `Campaign deleted (was ${humanizeStatus(text('status')).toLowerCase()})`;
      case 'ROLLBACK_STARTED':
        return `Rollback to version ${text('previousFirmwareVersion')} started`;
      case 'ROLLBACK_COMPLETED':
        return `${text('deviceId')} rolled back to ${text('previousFirmwareVersion')}`;
      case 'ROLLBACK_FAILED':
        return d['deviceId']
          ? `${text('deviceId')} rollback failed`
          : `Rollback not started: ${text('reason')}`;
      case 'KEY_ROTATED':
        return `Signing key ${text('previousKeyId')} replaced by ${text('newKeyId')}`;
      case 'EXPORTED':
        return `${text('rows')} entries exported${d['truncated'] ? ' (limit reached)' : ''}`;
      default:
        return '';
    }
  }

  private patch(update: Partial<AuditViewModel>): void {
    this.vmSubject.next({ ...this.vmSubject.value, ...update });
  }

  private loadFilterOptions(): void {
    this.api.get<AuditFilterOptions>('audit-logs/filters').subscribe({
      next: (options) => this.patch({ options }),
      // The list request reports the problem; the drop-downs keep their defaults.
      error: () => undefined,
    });
  }

  private filterParams(): ApiQueryParams {
    const f = this.vmSubject.value.filters;
    const params: ApiQueryParams = {};
    const from = dayBoundary(f.from, 'start');
    const to = dayBoundary(f.to, 'end');
    if (from) params['from'] = from;
    if (to) params['to'] = to;
    for (const key of ['source', 'action', 'actor', 'search'] as const) {
      if (f[key].trim()) params[key] = f[key].trim();
    }
    return params;
  }

  private saveCsv(response: HttpResponse<Blob>): void {
    if (!response.body) return;
    if (response.headers.get('X-Audit-Export-Truncated') === 'true') {
      this.notifications.showInfo(
        'The export stopped at 10,000 entries. Narrow the dates to export the rest.',
      );
    }
    const name =
      /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ??
      'audit-log.csv';
    const url = URL.createObjectURL(response.body);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    URL.revokeObjectURL(url);
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}
