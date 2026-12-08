import { DatePipe, NgForOf, NgIf } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectorRef, Component, inject, OnDestroy, OnInit } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { forkJoin, Subscription, timer } from 'rxjs';
import { ApiService } from '../../core/http/api.service';
import { MaterialModule } from '../../shared/material/material.module';
import {
  CAMPAIGN_STATUS_LABELS,
  DEVICE_STATUS_LABELS,
  labelFor,
  OPERATORS,
  PAUSE_CONDITIONS,
  RULE_TYPES,
} from './campaign-labels';

interface CampaignDetail {
  id: string;
  name: string;
  description?: string;
  firmwareId: string;
  status: string;
  scheduleAt?: string;
  targetRules: Array<{ ruleType: string; operator: string; value: string }>;
  stages: Array<{
    stageNumber: number;
    stageName: string;
    devicePercentage: number;
    pauseCondition: string;
  }>;
  metadata?: Record<string, unknown>;
}

interface StageProgress {
  stageId: string;
  stageNumber: number;
  stageName: string;
  devicePercentage: number;
  pauseCondition: string;
  state: 'WAITING' | 'IN_PROGRESS' | 'COMPLETED';
  devices: number;
  success: number;
  failed: number;
}

interface DeviceProgress {
  deviceId: string;
  status: string;
  stageName?: string;
  previousFirmwareVersion?: string;
  firmwareVersion?: string;
  errorMessage?: string;
  rollbackStatus?: 'PENDING' | 'SUCCESS' | 'FAILED';
  lastUpdated: string;
}

interface AuditEntry {
  id: string;
  eventType: string;
  actor: string;
  timestamp: string;
  details: Record<string, unknown>;
}

interface CampaignReport {
  status: string;
  firmwareLabel?: string;
  pauseReason: string | null;
  totalDevices: number;
  stats: {
    pending: number;
    scheduled: number;
    inProgress: number;
    success: number;
    failed: number;
    permanentlyFailed: number;
  };
  stages: StageProgress[];
  deviceStatuses: DeviceProgress[];
  rollbackStats: { pending: number; success: number; failed: number };
  auditEntries: AuditEntry[];
}

const REFRESH_MS = 2000;

@Component({
  imports: [NgIf, NgForOf, DatePipe, MaterialModule, RouterLink],
  selector: 'app-ota-update-detail-page',
  template: `
    <section class="page-header">
      <a routerLink="/ota-updates" class="back-link">← All campaigns</a>
      <h1>{{ campaign?.name || 'Campaign details' }}</h1>
      <p *ngIf="campaign">{{ campaign.description || 'No description provided.' }}</p>
    </section>

    <section class="surface-panel" *ngIf="loading && !campaign">
      <div class="state-panel">
        <mat-spinner diameter="32"></mat-spinner>
        <span>Loading campaign details...</span>
      </div>
    </section>

    <section class="surface-panel" *ngIf="!loading && error && !campaign">
      <div class="state-panel">
        <span>Unable to load campaign details.</span>
        <button mat-button color="primary" (click)="loadCampaign()">Retry</button>
      </div>
    </section>

    <ng-container *ngIf="campaign">
      <!-- Status and actions -->
      <section class="surface-panel">
        <div class="header-row">
          <div class="summary">
            <span class="status-chip" [attr.data-status]="campaign.status">
              {{ statusLabel(campaign.status) }}
            </span>
            <div><strong>Firmware:</strong> {{ report?.firmwareLabel || campaign.firmwareId }}</div>
            <div>
              <strong>Start time:</strong>
              {{ campaign.scheduleAt ? (campaign.scheduleAt | date: 'medium') : 'Not set' }}
            </div>
          </div>
          <div class="campaign-actions">
            <button
              mat-flat-button
              color="primary"
              (click)="approve()"
              *ngIf="campaign.status === 'PENDING_APPROVAL'"
            >
              <mat-icon>verified</mat-icon>
              Approve rollout
            </button>
            <button mat-stroked-button (click)="pause()" [disabled]="campaign.status !== 'ACTIVE'">
              <mat-icon>pause</mat-icon>
              Pause
            </button>
            <button
              mat-flat-button
              color="primary"
              (click)="resume()"
              [disabled]="campaign.status !== 'PAUSED'"
            >
              <mat-icon>play_arrow</mat-icon>
              {{ awaitingNextStage ? 'Resume: start next stage' : 'Resume' }}
            </button>
            <button mat-stroked-button (click)="retry()" [disabled]="!failedCount">
              <mat-icon>refresh</mat-icon>
              Retry failed devices
            </button>
            <button mat-stroked-button color="warn" (click)="rollback()" [disabled]="!rollbackable">
              <mat-icon>undo</mat-icon>
              Roll back failed devices
            </button>
            <button
              mat-stroked-button
              color="warn"
              (click)="cancel()"
              [disabled]="campaign.status === 'COMPLETED' || campaign.status === 'CANCELLED'"
            >
              <mat-icon>cancel</mat-icon>
              Cancel campaign
            </button>
          </div>
        </div>

        <div class="notice warn" *ngIf="report?.pauseReason && campaign.status === 'PAUSED'">
          <mat-icon>info</mat-icon>
          <span>{{ report?.pauseReason }}</span>
        </div>
        <div class="notice" *ngIf="campaign.status === 'SCHEDULED'">
          <mat-icon>schedule</mat-icon>
          <span
            >The rollout starts automatically at the start time (checked every 30 seconds).</span
          >
        </div>
        <div class="notice" *ngIf="campaign.status === 'PENDING_APPROVAL'">
          <mat-icon>how_to_reg</mat-icon>
          <span>This rollout needs approval before it can start.</span>
        </div>
        <div class="notice error" *ngIf="actionMessage">
          <mat-icon>error_outline</mat-icon>
          <span>{{ actionMessage }}</span>
        </div>
      </section>

      <!-- Progress -->
      <section class="surface-panel" *ngIf="report && report.totalDevices > 0">
        <h3>Progress</h3>
        <div class="progress-bar" role="img" [attr.aria-label]="progressLabel">
          <div class="segment success" [style.width.%]="pct(report.stats.success)"></div>
          <div class="segment failed" [style.width.%]="pct(failedCount)"></div>
          <div class="segment active" [style.width.%]="pct(activeCount)"></div>
        </div>
        <div class="tiles">
          <div class="tile">
            <span class="value">{{ report.totalDevices }}</span>
            <span class="label">Targeted devices</span>
          </div>
          <div class="tile success">
            <span class="value">{{ report.stats.success }}</span>
            <span class="label">Updated</span>
          </div>
          <div class="tile active">
            <span class="value">{{ activeCount }}</span>
            <span class="label">Sent / installing</span>
          </div>
          <div class="tile">
            <span class="value">{{ report.stats.pending }}</span>
            <span class="label">Waiting for a later stage</span>
          </div>
          <div class="tile failed">
            <span class="value">{{ failedCount }}</span>
            <span class="label">Failed</span>
          </div>
          <div class="tile" *ngIf="rollbackTotal">
            <span class="value">{{ report.rollbackStats.success }} / {{ rollbackTotal }}</span>
            <span class="label">Rolled back</span>
          </div>
        </div>
      </section>

      <section
        class="surface-panel"
        *ngIf="
          report &&
          report.totalDevices === 0 &&
          campaign.status !== 'SCHEDULED' &&
          campaign.status !== 'PENDING_APPROVAL'
        "
      >
        <div class="notice warn">
          <mat-icon>search_off</mat-icon>
          <span>No registered devices matched the target rules.</span>
        </div>
      </section>

      <!-- Stages -->
      <section class="surface-panel">
        <h3>Rollout stages</h3>
        <table class="detail-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Stage</th>
              <th>Devices updated by end of stage</th>
              <th>Before the next stage</th>
              <th>State</th>
              <th>Result</th>
            </tr>
          </thead>
          <tbody>
            <tr *ngFor="let stage of stageRows">
              <td>{{ stage.stageNumber }}</td>
              <td>{{ stage.stageName }}</td>
              <td>{{ stage.devicePercentage }}%</td>
              <td>{{ pauseLabel(stage.pauseCondition) }}</td>
              <td>{{ stageStateLabel(stage.state) }}</td>
              <td>
                <ng-container *ngIf="stage.devices !== undefined">
                  {{ stage.success }}/{{ stage.devices }} updated
                  <span class="failed-text" *ngIf="stage.failed">· {{ stage.failed }} failed</span>
                </ng-container>
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <!-- Devices -->
      <section class="surface-panel" *ngIf="report && report.deviceStatuses.length">
        <h3>Devices</h3>
        <table class="detail-table">
          <thead>
            <tr>
              <th>Device</th>
              <th>Stage</th>
              <th>Status</th>
              <th>Firmware</th>
              <th>Details</th>
              <th>Last update</th>
            </tr>
          </thead>
          <tbody>
            <tr *ngFor="let device of report.deviceStatuses; trackBy: trackDevice">
              <td class="mono">{{ device.deviceId }}</td>
              <td>{{ device.stageName }}</td>
              <td>
                <span class="device-status" [attr.data-status]="device.status">
                  {{ deviceStatusLabel(device.status) }}
                </span>
                <span
                  class="rollback"
                  *ngIf="device.rollbackStatus"
                  [attr.data-rollback]="device.rollbackStatus"
                >
                  {{ rollbackLabel(device.rollbackStatus) }}
                </span>
              </td>
              <td>v{{ device.firmwareVersion || device.previousFirmwareVersion || '?' }}</td>
              <td class="detail-text">{{ device.errorMessage || '' }}</td>
              <td>{{ device.lastUpdated | date: 'mediumTime' }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <!-- Targeting -->
      <section class="surface-panel">
        <h3>Target devices</h3>
        <table class="detail-table">
          <thead>
            <tr>
              <th>Match devices by</th>
              <th>Condition</th>
              <th>Value</th>
            </tr>
          </thead>
          <tbody>
            <tr *ngFor="let rule of campaign.targetRules">
              <td>{{ label(ruleTypes, rule.ruleType) }}</td>
              <td>{{ label(operators, rule.operator) }}</td>
              <td>{{ rule.value }}</td>
            </tr>
          </tbody>
        </table>
        <p class="hint">
          Safety: pause when {{ campaign.metadata?.['pauseOnErrorRate'] ?? '–' }}% of updated
          devices fail{{
            campaign.metadata?.['autoRollback']
              ? ', then roll failed devices back automatically'
              : ''
          }}.
        </p>
      </section>

      <!-- Activity -->
      <section class="surface-panel" *ngIf="report?.auditEntries?.length">
        <h3>Activity</h3>
        <table class="detail-table">
          <tbody>
            <tr *ngFor="let entry of recentActivity">
              <td class="nowrap">{{ entry.timestamp | date: 'mediumTime' }}</td>
              <td>{{ describe(entry) }}</td>
              <td class="hint">{{ entry.actor }}</td>
            </tr>
          </tbody>
        </table>
      </section>
    </ng-container>
  `,
  styles: [
    `
      .surface-panel {
        margin-bottom: 16px;
        padding: 16px;
      }
      .back-link {
        font-size: 13px;
      }
      .state-panel {
        align-items: center;
        display: flex;
        gap: 12px;
        justify-content: center;
        min-height: 140px;
      }
      .header-row {
        align-items: flex-start;
        display: grid;
        gap: 16px;
        grid-template-columns: 1fr auto;
      }
      .summary {
        display: grid;
        gap: 6px;
      }
      .campaign-actions {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
        justify-content: flex-end;
        max-width: 640px;
      }
      .status-chip {
        justify-self: start;
        border-radius: 12px;
        padding: 2px 12px;
        font-weight: 600;
        background: #e8eaed;
      }
      .status-chip[data-status='ACTIVE'] {
        background: #d3e3fd;
        color: #0b57d0;
      }
      .status-chip[data-status='PAUSED'] {
        background: #fef7e0;
        color: #8a5a00;
      }
      .status-chip[data-status='COMPLETED'] {
        background: #e6f4ea;
        color: #137333;
      }
      .status-chip[data-status='CANCELLED'] {
        background: #fce8e6;
        color: #b3261e;
      }
      .notice {
        align-items: center;
        background: #f1f3f4;
        border-radius: 8px;
        display: flex;
        gap: 8px;
        margin-top: 12px;
        padding: 10px 12px;
      }
      .notice.warn {
        background: #fef7e0;
      }
      .notice.error {
        background: #fce8e6;
      }
      .progress-bar {
        background: #e8eaed;
        border-radius: 6px;
        display: flex;
        height: 12px;
        overflow: hidden;
      }
      .segment {
        transition: width 0.4s ease;
      }
      .segment.success {
        background: #1e8e3e;
      }
      .segment.failed {
        background: #d93025;
      }
      .segment.active {
        background: #4285f4;
      }
      .tiles {
        display: grid;
        gap: 12px;
        grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
        margin-top: 16px;
      }
      .tile {
        border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 8px;
        display: flex;
        flex-direction: column;
        padding: 10px 12px;
      }
      .tile .value {
        font-size: 24px;
        font-weight: 600;
      }
      .tile .label,
      .hint {
        color: rgba(0, 0, 0, 0.62);
        font-size: 12px;
      }
      .tile.success .value {
        color: #137333;
      }
      .tile.failed .value,
      .failed-text {
        color: #b3261e;
      }
      .tile.active .value {
        color: #0b57d0;
      }
      .detail-table {
        border-collapse: collapse;
        width: 100%;
      }
      .detail-table th,
      .detail-table td {
        border-bottom: 1px solid rgba(0, 0, 0, 0.08);
        padding: 8px 12px;
        text-align: left;
      }
      .detail-table th {
        text-transform: uppercase;
        font-size: 12px;
        color: rgba(0, 0, 0, 0.62);
      }
      .mono {
        font-family: monospace;
      }
      .nowrap {
        white-space: nowrap;
      }
      .detail-text {
        color: rgba(0, 0, 0, 0.7);
        font-size: 13px;
      }
      .device-status[data-status='SUCCESS'] {
        color: #137333;
        font-weight: 600;
      }
      .device-status[data-status='FAILED'],
      .device-status[data-status='PERMANENTLY_FAILED'] {
        color: #b3261e;
        font-weight: 600;
      }
      .device-status[data-status='IN_PROGRESS'],
      .device-status[data-status='SCHEDULED'] {
        color: #0b57d0;
      }
      .rollback {
        border-radius: 10px;
        font-size: 12px;
        margin-left: 6px;
        padding: 1px 8px;
        background: #fef7e0;
      }
      .rollback[data-rollback='SUCCESS'] {
        background: #e6f4ea;
      }
    `,
  ],
})
export class OtaUpdateDetailPageComponent implements OnInit, OnDestroy {
  private route = inject(ActivatedRoute);
  private api = inject(ApiService);
  // The portal runs without Zone.js: after async updates, tell Angular to re-render.
  private cdr = inject(ChangeDetectorRef);
  private refresh?: Subscription;

  readonly ruleTypes = RULE_TYPES;
  readonly operators = OPERATORS;

  campaign: CampaignDetail | null = null;
  report: CampaignReport | null = null;
  loading = false;
  error = false;
  actionMessage = '';

  ngOnInit(): void {
    this.loading = true;
    // Poll while the page is open so device progress appears live.
    this.refresh = timer(0, REFRESH_MS).subscribe(() => this.loadCampaign());
  }

  ngOnDestroy(): void {
    this.refresh?.unsubscribe();
  }

  loadCampaign(): void {
    const campaignId = this.route.snapshot.paramMap.get('id');
    if (!campaignId) {
      this.error = true;
      return;
    }
    forkJoin({
      campaign: this.api.get<CampaignDetail>(`campaigns/${campaignId}`),
      report: this.api.get<CampaignReport>(`campaigns/${campaignId}/report`),
    }).subscribe({
      next: ({ campaign, report }) => {
        this.campaign = campaign;
        this.report = report;
        this.loading = false;
        this.error = false;
        this.cdr.markForCheck();
      },
      error: () => {
        this.error = true;
        this.loading = false;
        this.cdr.markForCheck();
      },
    });
  }

  get failedCount(): number {
    return this.report ? this.report.stats.failed + this.report.stats.permanentlyFailed : 0;
  }

  get activeCount(): number {
    return this.report ? this.report.stats.scheduled + this.report.stats.inProgress : 0;
  }

  get rollbackTotal(): number {
    const stats = this.report?.rollbackStats;
    return stats ? stats.pending + stats.success + stats.failed : 0;
  }

  get rollbackable(): boolean {
    return !!this.report?.deviceStatuses.some(
      (device) =>
        (device.status === 'FAILED' || device.status === 'PERMANENTLY_FAILED') &&
        device.rollbackStatus !== 'SUCCESS' &&
        device.rollbackStatus !== 'PENDING',
    );
  }

  get awaitingNextStage(): boolean {
    return (
      this.campaign?.status === 'PAUSED' && !!this.report?.pauseReason?.includes('Click Resume')
    );
  }

  get progressLabel(): string {
    if (!this.report) return '';
    return `${this.report.stats.success} of ${this.report.totalDevices} devices updated, ${this.failedCount} failed`;
  }

  /** Stage rows from the report when available (with live counts), else from the campaign. */
  get stageRows(): Array<Partial<StageProgress> & CampaignDetail['stages'][number]> {
    if (this.report?.stages?.length) return this.report.stages;
    return this.campaign?.stages ?? [];
  }

  get recentActivity(): AuditEntry[] {
    return [...(this.report?.auditEntries ?? [])].reverse().slice(0, 15);
  }

  pct(count: number): number {
    return this.report?.totalDevices ? (count / this.report.totalDevices) * 100 : 0;
  }

  label(options: { value: string; label: string }[], value: string): string {
    return labelFor(options, value);
  }

  pauseLabel(value: string): string {
    return labelFor(PAUSE_CONDITIONS, value);
  }

  statusLabel(status: string): string {
    return CAMPAIGN_STATUS_LABELS[status] ?? status;
  }

  deviceStatusLabel(status: string): string {
    return DEVICE_STATUS_LABELS[status] ?? status;
  }

  stageStateLabel(state?: string): string {
    if (state === 'COMPLETED') return 'Finished';
    if (state === 'IN_PROGRESS') return 'Running';
    return 'Not started';
  }

  rollbackLabel(status: string): string {
    if (status === 'SUCCESS') return 'Rolled back';
    if (status === 'FAILED') return 'Rollback failed';
    return 'Rolling back…';
  }

  describe(entry: AuditEntry): string {
    const d = entry.details ?? {};
    switch (entry.eventType) {
      case 'CREATED':
        return `Campaign created for v${d['version'] ?? '?'}`;
      case 'STARTED':
        return d['approved']
          ? 'Rollout approved'
          : `Rollout started: ${d['targetDevices']} devices matched`;
      case 'STAGE_STARTED':
        return `Stage "${d['stage']}" started: update sent to ${d['devices']} devices`;
      case 'STAGE_COMPLETED':
        return `Stage "${d['stage']}" finished: ${d['succeeded']}/${d['devices']} updated`;
      case 'PAUSED':
        if (d['cancelled']) return 'Campaign cancelled';
        if (d['automatic']) {
          return `Paused automatically: failure rate ${Number(d['failureRate']).toFixed(0)}% reached the ${d['threshold']}% threshold`;
        }
        if (d['stageGate']) return `Paused: waiting for approval to start "${d['nextStage']}"`;
        return 'Paused by an operator';
      case 'RESUMED':
        return 'Resumed';
      case 'COMPLETED':
        return `Campaign completed: ${d['succeeded']}/${d['total']} devices updated`;
      case 'DEVICE_RETRIED':
        return `Retry sent to ${(d['deviceIds'] as string[] | undefined)?.length ?? 0} devices`;
      case 'ROLLBACK_STARTED':
        return `Rollback to v${d['previousFirmwareVersion']} sent to ${(d['deviceIds'] as string[] | undefined)?.length ?? 0} devices`;
      case 'ROLLBACK_COMPLETED':
        return `${d['deviceId']} rolled back to v${d['previousFirmwareVersion']}`;
      case 'ROLLBACK_FAILED':
        return d['deviceId']
          ? `${d['deviceId']} rollback failed`
          : `Rollback not started: ${d['reason'] ?? ''}`;
      default:
        return entry.eventType;
    }
  }

  trackDevice(_: number, device: DeviceProgress): string {
    return device.deviceId;
  }

  pause(): void {
    this.act('pause');
  }

  resume(): void {
    this.act('resume');
  }

  approve(): void {
    this.act('approve');
  }

  cancel(): void {
    if (!window.confirm('Cancel this campaign? Devices not yet updated will not receive it.'))
      return;
    this.act('cancel');
  }

  retry(): void {
    this.act('retry', { deviceIds: [] });
  }

  rollback(): void {
    this.act('rollback', { deviceIds: [] });
  }

  private act(action: string, body: object = {}): void {
    if (!this.campaign) return;
    this.actionMessage = '';
    this.api.post<object, unknown>(`campaigns/${this.campaign.id}/${action}`, body).subscribe({
      next: () => this.loadCampaign(),
      error: (error: HttpErrorResponse) => {
        this.actionMessage = `Could not ${action}: ${error.error?.message ?? error.message}`;
        this.cdr.markForCheck();
      },
    });
  }
}
