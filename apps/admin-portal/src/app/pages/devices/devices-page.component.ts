import { AsyncPipe, DatePipe } from '@angular/common';
import { Component, DestroyRef, inject, OnInit } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { MatPaginatorModule, PageEvent } from '@angular/material/paginator';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { MatTooltipModule } from '@angular/material/tooltip';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { BehaviorSubject, finalize } from 'rxjs';
import { ApiQueryParams, ApiService } from '../../core/http/api.service';
import { NotificationService } from '../../core/notifications/notification.service';
import { MaterialModule } from '../../shared/material/material.module';
import {
  PageHeaderComponent,
  RelativeTimePipe,
  StatePanelComponent,
  UtcPipe,
  StatusBadgeComponent,
  humanizeStatus,
} from '../../shared/ui';

interface DeviceCertificateMetadata {
  readonly certificateId: string;
  readonly status: string;
}

interface DeviceResponse {
  readonly id: string;
  readonly serialNumber: string;
  readonly deviceModel: string;
  readonly firmwareVersion: string;
  readonly customerId: string;
  readonly status: string;
  readonly onboardingStatus: string;
  readonly certificate: DeviceCertificateMetadata | null;
  readonly lastSeenAt: string | null;
  readonly connectivityStatus: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface DeviceInventoryResponse {
  readonly items: readonly DeviceResponse[];
  readonly page: number;
  readonly size: number;
  readonly totalItems: number;
  readonly totalPages: number;
}

interface DeviceFilters {
  readonly serialNumber: string;
  readonly firmwareVersion: string;
  readonly status: string;
}

interface DevicesViewModel {
  readonly items: readonly DeviceResponse[];
  readonly filters: DeviceFilters;
  readonly page: number;
  readonly size: number;
  readonly totalItems: number;
  readonly totalPages: number;
  readonly loading: boolean;
  readonly error: boolean;
}

const EMPTY_FILTERS: DeviceFilters = { serialNumber: '', firmwareVersion: '', status: '' };

/**
 * Device status is free text: registration sets ACTIVE and devices report values such as
 * ONLINE or OFFLINE in heartbeats. These are always offered; other values are added once seen.
 */
const KNOWN_DEVICE_STATUSES = ['ACTIVE', 'ONLINE', 'OFFLINE'];

@Component({
  imports: [
    AsyncPipe,
    DatePipe,
    FormsModule,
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
  selector: 'app-devices-page',
  styles: `
    .inventory-toolbar {
      align-items: center;
      display: grid;
      gap: 12px;
      grid-template-columns: minmax(220px, 1.4fr) repeat(2, minmax(160px, 1fr)) auto auto;
    }

    .inventory-toolbar mat-form-field {
      width: 100%;
    }

    .inventory-panel {
      position: relative;
    }

    .loading-bar {
      position: absolute;
      top: 0;
      right: 0;
      left: 0;
      z-index: 2;
    }

    .inventory-table {
      min-width: 1080px;
    }

    .inventory-table td {
      white-space: nowrap;
    }

    .serial-link {
      font-weight: 600;
    }

    .inventory-footer {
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

    .filter-summary {
      align-items: center;
      display: flex;
      gap: 8px;
    }

    @media (max-width: 1100px) {
      .inventory-toolbar {
        grid-template-columns: 1fr 1fr;
      }
    }

    @media (max-width: 700px) {
      .inventory-toolbar {
        grid-template-columns: 1fr;
      }

      .inventory-footer {
        align-items: stretch;
        flex-direction: column;
      }
    }
  `,
  template: `
    @if (vm$ | async; as vm) {
      <app-page-header
        title="Devices"
        subtitle="Inventory of registered devices: search, filter and export."
        [breadcrumbs]="[{ label: 'Fleet' }, { label: 'Devices' }]"
      >
        <button mat-stroked-button type="button" (click)="loadDevices()" [disabled]="vm.loading">
          <mat-icon>refresh</mat-icon>
          <span>Refresh</span>
        </button>
        <button mat-flat-button type="button" (click)="exportCsv()" [disabled]="vm.loading">
          <mat-icon>download</mat-icon>
          <span>Export CSV</span>
        </button>
      </app-page-header>

      <section class="surface-panel surface-panel--flush inventory-panel">
        @if (vm.loading && vm.items.length) {
          <mat-progress-bar class="loading-bar" mode="indeterminate" />
        }

        <form class="panel-toolbar inventory-toolbar" (ngSubmit)="applyFilters()">
          <mat-form-field appearance="outline" subscriptSizing="dynamic">
            <mat-label>Serial number</mat-label>
            <mat-icon matPrefix>search</mat-icon>
            <input
              matInput
              name="serialNumber"
              [ngModel]="vm.filters.serialNumber"
              (ngModelChange)="updateFilters({ serialNumber: $event })"
            />
          </mat-form-field>

          <mat-form-field appearance="outline" subscriptSizing="dynamic">
            <mat-label>Firmware version</mat-label>
            <input
              matInput
              name="firmwareVersion"
              placeholder="e.g. 2.1.0"
              [ngModel]="vm.filters.firmwareVersion"
              (ngModelChange)="updateFilters({ firmwareVersion: $event })"
            />
          </mat-form-field>

          <mat-form-field appearance="outline" subscriptSizing="dynamic">
            <mat-label>Status</mat-label>
            <mat-select
              name="status"
              [ngModel]="vm.filters.status"
              (ngModelChange)="selectStatus($event)"
            >
              <mat-option value="">All statuses</mat-option>
              @for (status of statusOptions(vm.filters.status); track status) {
                <mat-option [value]="status">{{ statusLabel(status) }}</mat-option>
              }
            </mat-select>
          </mat-form-field>

          <button mat-flat-button type="submit" [disabled]="vm.loading">
            <mat-icon>filter_list</mat-icon>
            <span>Apply filters</span>
          </button>

          <button
            mat-button
            type="button"
            (click)="resetFilters()"
            [disabled]="vm.loading || !hasFilters(vm.filters)"
          >
            Clear
          </button>
        </form>

        @if (vm.loading && !vm.items.length) {
          <app-state-panel kind="loading" title="Loading devices" />
        } @else if (vm.error) {
          <app-state-panel
            kind="error"
            title="Unable to load devices."
            message="The device service did not respond. Check your connection and try again."
          >
            <button mat-stroked-button type="button" (click)="loadDevices()">Retry</button>
          </app-state-panel>
        } @else if (vm.items.length === 0) {
          <app-state-panel
            icon="devices_other"
            title="No devices found."
            [message]="
              hasFilters(vm.filters)
                ? 'No device matches these filters.'
                : 'Devices appear here once they register with the platform.'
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
            <table class="data-table inventory-table">
              <thead>
                <tr>
                  <th scope="col">Serial number</th>
                  <th scope="col">Model</th>
                  <th scope="col">Firmware</th>
                  <th scope="col">Owner</th>
                  <th scope="col">Status</th>
                  <th scope="col">Connectivity</th>
                  <th scope="col">Last seen</th>
                  <th scope="col">Onboarding</th>
                  <th scope="col">Certificate</th>
                  <th scope="col">Created</th>
                </tr>
              </thead>
              <tbody>
                @for (device of vm.items; track device.id) {
                  <tr>
                    <td>
                      <a
                        class="mono serial-link"
                        [routerLink]="['/devices', device.serialNumber]"
                        >{{ device.serialNumber }}</a
                      >
                    </td>
                    <td>{{ device.deviceModel }}</td>
                    <td class="mono">{{ device.firmwareVersion }}</td>
                    <td>{{ device.customerId }}</td>
                    <td><app-status-badge [status]="device.status" /></td>
                    <td><app-status-badge [status]="device.connectivityStatus" /></td>
                    <td>
                      @if (device.lastSeenAt) {
                        <span [matTooltip]="(device.lastSeenAt | utc | date: 'medium') ?? ''">{{
                          device.lastSeenAt | relativeTime
                        }}</span>
                      } @else {
                        <span class="muted">Never</span>
                      }
                    </td>
                    <td><app-status-badge [status]="device.onboardingStatus" /></td>
                    <td>
                      <app-status-badge
                        [status]="device.certificate?.status ?? 'NOT_ISSUED'"
                        [label]="device.certificate ? null : 'Not issued'"
                      />
                    </td>
                    <td [matTooltip]="(device.createdAt | utc | date: 'medium') ?? ''">
                      {{ device.createdAt | utc | date: 'mediumDate' }}
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }

        <div class="panel-footer inventory-footer">
          <span class="result-count num">
            Showing {{ vm.items.length }} of {{ vm.totalItems }} devices
          </span>
          <mat-paginator
            [length]="vm.totalItems"
            [pageIndex]="vm.page"
            [pageSize]="vm.size"
            [pageSizeOptions]="pageSizeOptions"
            [disabled]="vm.loading"
            showFirstLastButtons
            aria-label="Device pages"
            (page)="onPage($event)"
          />
        </div>
      </section>
    }
  `,
})
export class DevicesPageComponent implements OnInit {
  private readonly api = inject(ApiService);
  private readonly notifications = inject(NotificationService);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly pageSizeOptions = [10, 20, 50, 100];
  /** Status values seen in results, so unusual ones can be picked too. */
  private readonly seenStatuses = new Set<string>();
  private readonly vmSubject = new BehaviorSubject<DevicesViewModel>({
    items: [],
    filters: EMPTY_FILTERS,
    page: 0,
    size: 20,
    totalItems: 0,
    totalPages: 0,
    loading: true,
    error: false,
  });

  readonly vm$ = this.vmSubject.asObservable();

  ngOnInit(): void {
    // The top-bar search links here with ?serialNumber=…, and can do so while the page is open.
    // Coming back without the parameter (the Devices link in the sidebar) shows every device.
    let firstVisit = true;
    this.route.queryParamMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      const serialNumber = params.get('serialNumber');
      if (serialNumber !== null) {
        this.updateFilters({ ...EMPTY_FILTERS, serialNumber });
      } else if (!firstVisit) {
        this.updateFilters(EMPTY_FILTERS);
      }
      firstVisit = false;
      this.loadDevices(0);
    });
  }

  loadDevices(page = this.vmSubject.value.page): void {
    const nextPage = Math.max(0, page);
    this.vmSubject.next({ ...this.vmSubject.value, page: nextPage, loading: true, error: false });
    this.api
      .get<DeviceInventoryResponse>(
        '/devices',
        this.queryParams(nextPage, this.vmSubject.value.size),
      )
      .pipe(finalize(() => this.vmSubject.next({ ...this.vmSubject.value, loading: false })))
      .subscribe({
        next: (response) =>
          this.vmSubject.next({
            ...this.vmSubject.value,
            items: this.rememberStatuses(response.items),
            page: response.page,
            size: response.size,
            totalItems: response.totalItems,
            totalPages: response.totalPages,
            error: false,
          }),
        error: () => {
          this.vmSubject.next({ ...this.vmSubject.value, error: true });
          this.notifications.showError('Unable to load devices.');
        },
      });
  }

  updateFilters(update: Partial<DeviceFilters>): void {
    this.vmSubject.next({
      ...this.vmSubject.value,
      filters: { ...this.vmSubject.value.filters, ...update },
    });
  }

  /** The status filter applies as soon as a status is picked. */
  selectStatus(status: string): void {
    this.updateFilters({ status: status ?? '' });
    this.loadDevices(0);
  }

  /** Known statuses, any others seen in results, and the current choice, in that order. */
  statusOptions(current: string): string[] {
    const options = new Set([...KNOWN_DEVICE_STATUSES, ...this.seenStatuses]);
    if (current.trim()) options.add(current.trim().toUpperCase());
    return [...options];
  }

  statusLabel(status: string): string {
    return humanizeStatus(status);
  }

  hasFilters(filters: DeviceFilters): boolean {
    return Object.values(filters).some((value) => value.trim() !== '');
  }

  applyFilters(): void {
    this.loadDevices(0);
  }

  resetFilters(): void {
    this.vmSubject.next({ ...this.vmSubject.value, filters: EMPTY_FILTERS });
    this.loadDevices(0);
  }

  onPage(event: PageEvent): void {
    if (event.pageSize !== this.vmSubject.value.size) {
      this.setPageSize(event.pageSize);
    } else {
      this.loadDevices(event.pageIndex);
    }
  }

  setPageSize(value: number | string): void {
    const size = Math.min(Math.max(Number(value) || 20, 1), 100);
    this.vmSubject.next({ ...this.vmSubject.value, size });
    this.loadDevices(0);
  }

  exportCsv(): void {
    this.api.download('/devices/export', this.filterParams()).subscribe({
      next: (blob) => this.saveCsv(blob),
      error: () => this.notifications.showError('Unable to export devices.'),
    });
  }

  private rememberStatuses(items: readonly DeviceResponse[]): readonly DeviceResponse[] {
    for (const item of items) {
      const status = item.status?.trim().toUpperCase();
      if (status) this.seenStatuses.add(status);
    }
    return items;
  }

  private queryParams(page: number, size: number): ApiQueryParams {
    return { ...this.filterParams(), page, size };
  }

  private filterParams(): ApiQueryParams {
    const filters = this.vmSubject.value.filters;
    const params: ApiQueryParams = {};
    if (filters.serialNumber.trim()) {
      params['serialNumber'] = filters.serialNumber.trim();
    }
    if (filters.firmwareVersion.trim()) {
      params['firmwareVersion'] = filters.firmwareVersion.trim();
    }
    if (filters.status.trim()) {
      params['status'] = filters.status.trim();
    }
    return params;
  }

  private saveCsv(blob: Blob): void {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'device-inventory.csv';
    anchor.click();
    URL.revokeObjectURL(url);
  }
}
