import { DatePipe, DecimalPipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectorRef, Component, inject, OnDestroy, OnInit } from '@angular/core';
import { MatTooltipModule } from '@angular/material/tooltip';
import { ActivatedRoute } from '@angular/router';
import { filter, forkJoin, Subscription } from 'rxjs';
import { AuthService } from '../../core/auth/auth.service';
import { ApiService } from '../../core/http/api.service';
import { LiveStreamService } from '../../core/http/live-stream.service';
import { MaterialModule } from '../../shared/material/material.module';
import {
  PageHeaderComponent,
  RelativeTimePipe,
  StatePanelComponent,
  StatusBadgeComponent,
  statusTone,
  StatusTone,
} from '../../shared/ui';
import { ConfirmService } from '../../shared/ui/confirm-dialog.component';
import {
  CAMPAIGN_STATUS_LABELS,
  CAMPAIGN_TONES,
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
  createdAt?: string;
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

type DeviceFilter = 'all' | 'failed' | 'active';

const FAILED_STATUSES = ['FAILED', 'PERMANENTLY_FAILED'];
const ACTIVE_STATUSES = ['SCHEDULED', 'IN_PROGRESS', 'RETRYING'];

@Component({
  imports: [
    DatePipe,
    DecimalPipe,
    MaterialModule,
    MatTooltipModule,
    PageHeaderComponent,
    RelativeTimePipe,
    StatePanelComponent,
    StatusBadgeComponent,
  ],
  selector: 'app-ota-update-detail-page',
  template: `
    <app-page-header
      [title]="campaign?.name || 'Campaign details'"
      [subtitle]="campaign ? campaign.description || 'No description provided.' : ''"
      [breadcrumbs]="[
        { label: 'Software' },
        { label: 'OTA Updates', route: '/ota-updates' },
        { label: campaign?.name || 'Campaign' },
      ]"
    >
      @if (campaign) {
        <app-status-badge
          class="header-status"
          [status]="campaign.status"
          [label]="statusLabel(campaign.status)"
          [tone]="campaignTone(campaign.status)"
        />
        @if (campaign.status === 'PENDING_APPROVAL' && canApprove) {
          <button mat-flat-button type="button" (click)="approve()">
            <mat-icon>verified</mat-icon>
            <span>Approve rollout</span>
          </button>
        }
        @if (canWrite) {
          @if (campaign.status === 'ACTIVE') {
            <button mat-stroked-button type="button" (click)="pause()">
              <mat-icon>pause</mat-icon>
              <span>Pause</span>
            </button>
          }
          @if (campaign.status === 'PAUSED') {
            <button mat-flat-button type="button" (click)="resume()">
              <mat-icon>play_arrow</mat-icon>
              <span>{{ awaitingNextStage ? 'Resume: start next stage' : 'Resume' }}</span>
            </button>
          }
          @if (failedCount) {
            <button mat-stroked-button type="button" (click)="retry()">
              <mat-icon>refresh</mat-icon>
              <span>Retry failed devices</span>
            </button>
          }
          <button
            mat-icon-button
            type="button"
            [matMenuTriggerFor]="moreActions"
            aria-label="More campaign actions"
            matTooltip="More actions"
          >
            <mat-icon>more_vert</mat-icon>
          </button>
          <mat-menu #moreActions="matMenu" xPosition="before">
            <button mat-menu-item type="button" (click)="rollback()" [disabled]="!rollbackable">
              <mat-icon>undo</mat-icon>
              <span>Roll back failed devices</span>
            </button>
            <button
              mat-menu-item
              type="button"
              class="danger-item"
              (click)="cancel()"
              [disabled]="campaign.status === 'COMPLETED' || campaign.status === 'CANCELLED'"
            >
              <mat-icon>cancel</mat-icon>
              <span>Cancel campaign</span>
            </button>
          </mat-menu>
        }
      }
    </app-page-header>

    @if (loading && !campaign) {
      <section class="surface-panel">
        <app-state-panel kind="loading" title="Loading campaign details..." />
      </section>
    } @else if (error && !campaign) {
      <section class="surface-panel">
        <app-state-panel kind="error" title="Unable to load campaign details.">
          <button mat-stroked-button type="button" (click)="loadCampaign()">Retry</button>
        </app-state-panel>
      </section>
    }

    @if (campaign) {
      <div class="notices">
        @if (stale) {
          <div class="notice error" role="status">
            <mat-icon>cloud_off</mat-icon>
            <span>Connection lost: showing the last data received. Retrying automatically.</span>
          </div>
        }
        @if (report?.pauseReason && campaign.status === 'PAUSED') {
          <div class="notice warn">
            <mat-icon>pause_circle</mat-icon>
            <span>{{ report?.pauseReason }}</span>
          </div>
        }
        @if (campaign.status === 'SCHEDULED') {
          <div class="notice">
            <mat-icon>schedule</mat-icon>
            <span
              >The rollout starts automatically at the start time (checked every 30 seconds).</span
            >
          </div>
        }
        @if (campaign.status === 'PENDING_APPROVAL') {
          <div class="notice warn">
            <mat-icon>how_to_reg</mat-icon>
            <span>This rollout needs approval before it can start.</span>
          </div>
        }
        @if (actionMessage) {
          <div class="notice error" role="alert">
            <mat-icon>error_outline</mat-icon>
            <span>{{ actionMessage }}</span>
          </div>
        }
      </div>

      <div class="detail-layout">
        <div class="main-column">
          <!-- Progress -->
          @if (report && report.totalDevices > 0) {
            <section class="surface-panel">
              <header class="panel-header">
                <div>
                  <h2>Progress</h2>
                  <p>{{ progressLabel }}</p>
                </div>
                <span class="percent num">{{ pct(report.stats.success) | number: '1.0-0' }}%</span>
              </header>
              <div class="progress-bar" role="img" [attr.aria-label]="progressLabel">
                <div class="segment success" [style.width.%]="pct(report.stats.success)"></div>
                <div class="segment failed" [style.width.%]="pct(failedCount)"></div>
                <div class="segment active" [style.width.%]="pct(activeCount)"></div>
              </div>
              <div class="legend">
                <span><i class="key success"></i>Updated</span>
                <span><i class="key failed"></i>Failed</span>
                <span><i class="key active"></i>Sent / installing</span>
                <span><i class="key"></i>Waiting</span>
              </div>
              <div class="tiles">
                <div class="tile">
                  <span class="label">Targeted</span>
                  <span class="value num">{{ report.totalDevices }}</span>
                </div>
                <div class="tile success">
                  <span class="label">Updated</span>
                  <span class="value num">{{ report.stats.success }}</span>
                </div>
                <div class="tile active">
                  <span class="label">Sent / installing</span>
                  <span class="value num">{{ activeCount }}</span>
                </div>
                <div class="tile">
                  <span class="label">Waiting for a later stage</span>
                  <span class="value num">{{ report.stats.pending }}</span>
                </div>
                <div class="tile failed">
                  <span class="label">Failed</span>
                  <span class="value num">{{ failedCount }}</span>
                </div>
                @if (rollbackTotal) {
                  <div class="tile">
                    <span class="label">Rolled back</span>
                    <span class="value num"
                      >{{ report.rollbackStats.success }} / {{ rollbackTotal }}</span
                    >
                  </div>
                }
              </div>
            </section>
          }

          @if (
            report &&
            report.totalDevices === 0 &&
            campaign.status !== 'SCHEDULED' &&
            campaign.status !== 'PENDING_APPROVAL'
          ) {
            <section class="surface-panel">
              <app-state-panel
                data-compact
                icon="search_off"
                title="No registered devices matched the target rules."
              />
            </section>
          }

          <!-- Stages -->
          <section class="surface-panel">
            <header class="panel-header">
              <div>
                <h2>Rollout stages</h2>
                <p>Percentages are a running total of targeted devices.</p>
              </div>
            </header>
            <ol class="stepper">
              @for (stage of stageRows; track stage.stageNumber) {
                <li class="step" [attr.data-state]="stage.state ?? 'WAITING'">
                  <span class="step-marker" aria-hidden="true">
                    @if (stage.state === 'COMPLETED') {
                      <mat-icon>check</mat-icon>
                    } @else {
                      {{ stage.stageNumber }}
                    }
                  </span>
                  <div class="step-body">
                    <div class="step-title">
                      <strong>{{ stage.stageName }}</strong>
                      <app-status-badge
                        [label]="stageStateLabel(stage.state)"
                        [tone]="stageTone(stage.state)"
                      />
                    </div>
                    <span class="step-meta">{{ stage.devicePercentage }}% of devices</span>
                    <span class="step-meta">{{ pauseLabel(stage.pauseCondition) }}</span>
                    @if (stage.devices !== undefined) {
                      <span class="step-result num">
                        {{ stage.success }}/{{ stage.devices }} updated
                        @if (stage.failed) {
                          <span class="failed-text">· {{ stage.failed }} failed</span>
                        }
                      </span>
                    }
                  </div>
                </li>
              }
            </ol>
          </section>

          <!-- Devices -->
          @if (report && report.deviceStatuses.length) {
            <section class="surface-panel surface-panel--flush">
              <header class="panel-header">
                <div>
                  <h2>Devices</h2>
                  <p>{{ report.deviceStatuses.length }} devices in this campaign</p>
                </div>
                <div class="segmented" role="group" aria-label="Filter devices">
                  @for (option of deviceFilters; track option.value) {
                    <button
                      type="button"
                      [class.selected]="deviceFilter === option.value"
                      [attr.aria-pressed]="deviceFilter === option.value"
                      (click)="deviceFilter = option.value"
                    >
                      {{ option.label }}
                      <span class="num">{{ deviceCount(option.value) }}</span>
                    </button>
                  }
                </div>
              </header>
              @if (filteredDevices.length) {
                <div class="table-scroll">
                  <table class="data-table">
                    <thead>
                      <tr>
                        <th scope="col">Device</th>
                        <th scope="col">Stage</th>
                        <th scope="col">Status</th>
                        <th scope="col">Firmware</th>
                        <th scope="col">Details</th>
                        <th scope="col" class="cell-right">Last update</th>
                      </tr>
                    </thead>
                    <tbody>
                      @for (device of filteredDevices; track device.deviceId) {
                        <tr>
                          <td class="mono nowrap">{{ device.deviceId }}</td>
                          <td>{{ device.stageName }}</td>
                          <td class="nowrap">
                            <app-status-badge
                              [status]="device.status"
                              [label]="deviceStatusLabel(device.status)"
                              [tone]="deviceTone(device.status)"
                            />
                            @if (device.rollbackStatus) {
                              <app-status-badge
                                class="rollback"
                                [label]="rollbackLabel(device.rollbackStatus)"
                                [tone]="rollbackTone(device.rollbackStatus)"
                              />
                            }
                          </td>
                          <td class="mono">
                            v{{ device.firmwareVersion || device.previousFirmwareVersion || '?' }}
                          </td>
                          <td class="detail-text">{{ device.errorMessage || '' }}</td>
                          <td
                            class="cell-right nowrap muted"
                            [matTooltip]="(device.lastUpdated | date: 'medium') ?? ''"
                          >
                            {{ device.lastUpdated | date: 'mediumTime' }}
                          </td>
                        </tr>
                      }
                    </tbody>
                  </table>
                </div>
              } @else {
                <app-state-panel data-compact title="No devices in this view." />
              }
            </section>
          }
        </div>

        <aside class="side-column">
          <!-- Summary -->
          <section class="surface-panel">
            <header class="panel-header"><h2>Campaign</h2></header>
            <dl class="facts">
              <dt>Firmware</dt>
              <dd class="mono">{{ report?.firmwareLabel || campaign.firmwareId }}</dd>
              <dt>Start time</dt>
              <dd>
                @if (campaign.scheduleAt) {
                  {{ campaign.scheduleAt | date: 'medium' }}
                  <span class="sub">{{ campaign.scheduleAt | relativeTime }}</span>
                } @else {
                  Not set
                }
              </dd>
              @if (campaign.createdAt) {
                <dt>Created</dt>
                <dd>{{ campaign.createdAt | date: 'medium' }}</dd>
              }
              <dt>Stages</dt>
              <dd>{{ stageRows.length }}</dd>
            </dl>
          </section>

          <!-- Targeting -->
          <section class="surface-panel">
            <header class="panel-header">
              <div>
                <h2>Target devices</h2>
                <p>A device must match every rule.</p>
              </div>
            </header>
            <ul class="rules">
              @for (rule of campaign.targetRules; track $index) {
                <li>
                  <span class="rule-type">{{ label(ruleTypes, rule.ruleType) }}</span>
                  <span class="muted">{{ label(operators, rule.operator) }}</span>
                  <code>{{ rule.value }}</code>
                </li>
              } @empty {
                <li class="muted">No rules: all devices.</li>
              }
            </ul>
          </section>

          <!-- Safety -->
          <section class="surface-panel">
            <header class="panel-header"><h2>Safety settings</h2></header>
            <dl class="facts">
              <dt>Pause rollout at</dt>
              <dd>{{ campaign.metadata?.['pauseOnErrorRate'] ?? '–' }}% failed</dd>
              <dt>Auto rollback</dt>
              <dd>{{ campaign.metadata?.['autoRollback'] ? 'On' : 'Off' }}</dd>
              <dt>Retry failed</dt>
              <dd>
                @if (campaign.metadata?.['enableAutoRetry']) {
                  Up to {{ campaign.metadata?.['retryAttempts'] ?? '?' }} times
                } @else {
                  Off
                }
              </dd>
            </dl>
          </section>

          <!-- Activity -->
          @if (report?.auditEntries?.length) {
            <section class="surface-panel">
              <header class="panel-header"><h2>Activity</h2></header>
              <ol class="activity">
                @for (entry of recentActivity; track entry.id) {
                  <li [attr.data-event]="entry.eventType">
                    <span class="activity-dot" aria-hidden="true"></span>
                    <p>{{ describe(entry) }}</p>
                    <span class="sub" [matTooltip]="(entry.timestamp | date: 'medium') ?? ''"
                      >{{ entry.timestamp | relativeTime }} · {{ entry.actor }}</span
                    >
                  </li>
                }
              </ol>
            </section>
          }
        </aside>
      </div>
    }
  `,
  styles: [
    `
      .notices {
        display: grid;
        gap: 8px;
        margin-bottom: 16px;
      }
      .notices:empty {
        display: none;
      }
      .notice {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 10px 14px;
        border: 1px solid var(--app-info-bg);
        border-radius: var(--app-radius);
        background: var(--app-info-bg);
        color: var(--app-info-fg);
      }
      .notice.warn {
        border-color: #f5dc9b;
        background: var(--app-warning-bg);
        color: var(--app-warning-fg);
      }
      .notice.error {
        border-color: #f4bfbb;
        background: var(--app-danger-bg);
        color: var(--app-danger-fg);
      }
      .detail-layout {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 340px;
        gap: 16px;
        align-items: start;
      }
      .main-column,
      .side-column {
        display: grid;
        gap: 16px;
        min-width: 0;
      }
      .main-column .surface-panel + .surface-panel,
      .side-column .surface-panel + .surface-panel {
        margin-top: 0;
      }
      .percent {
        font-size: 1.5rem;
        font-weight: 650;
      }
      .progress-bar {
        display: flex;
        height: 10px;
        overflow: hidden;
        border-radius: 999px;
        background: var(--app-neutral-bg);
      }
      .segment {
        transition: width 0.4s ease;
      }
      .segment.success,
      .key.success {
        background: var(--app-success-dot);
      }
      .segment.failed,
      .key.failed {
        background: var(--app-danger-dot);
      }
      .segment.active,
      .key.active {
        background: var(--app-info-dot);
      }
      .legend {
        display: flex;
        flex-wrap: wrap;
        gap: 4px 16px;
        margin-top: 8px;
        color: var(--app-text-muted);
        font-size: 0.75rem;
      }
      .legend span {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      .key {
        display: inline-block;
        width: 8px;
        height: 8px;
        border-radius: 2px;
        background: var(--app-neutral-bg);
        box-shadow: inset 0 0 0 1px var(--app-border-strong);
      }
      .key.success,
      .key.failed,
      .key.active {
        box-shadow: none;
      }
      .tiles {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
        gap: 12px;
        margin-top: 16px;
      }
      .tile {
        display: grid;
        gap: 2px;
        padding: 10px 12px;
        border: 1px solid var(--app-border-color);
        border-left: 3px solid var(--app-border-strong);
        border-radius: var(--app-radius-sm);
        background: var(--app-surface-muted);
      }
      .tile.success {
        border-left-color: var(--app-success-dot);
      }
      .tile.failed {
        border-left-color: var(--app-danger-dot);
      }
      .tile.active {
        border-left-color: var(--app-info-dot);
      }
      .tile .label {
        color: var(--app-text-muted);
        font-size: 0.75rem;
      }
      .tile .value {
        font-size: 1.375rem;
        font-weight: 650;
      }
      .tile.success .value {
        color: var(--app-success-fg);
      }
      .tile.failed .value,
      .failed-text {
        color: var(--app-danger-fg);
      }
      .tile.active .value {
        color: var(--app-info-fg);
      }
      .stepper {
        display: grid;
        grid-auto-columns: minmax(180px, 1fr);
        grid-auto-flow: column;
        gap: 12px;
        margin: 0;
        padding: 0;
        overflow-x: auto;
        list-style: none;
      }
      .step {
        position: relative;
        display: grid;
        grid-template-columns: auto 1fr;
        gap: 10px;
        padding: 12px;
        border: 1px solid var(--app-border-color);
        border-radius: var(--app-radius);
      }
      .step[data-state='IN_PROGRESS'] {
        border-color: var(--app-info-dot);
        box-shadow: 0 0 0 3px var(--app-info-bg);
      }
      .step-marker {
        display: grid;
        width: 28px;
        height: 28px;
        place-items: center;
        border-radius: 50%;
        background: var(--app-neutral-bg);
        color: var(--app-neutral-fg);
        font-size: 0.8125rem;
        font-weight: 700;
      }
      .step[data-state='IN_PROGRESS'] .step-marker {
        background: var(--app-info-dot);
        color: #fff;
      }
      .step[data-state='COMPLETED'] .step-marker {
        background: var(--app-success-dot);
        color: #fff;
      }
      .step-marker mat-icon {
        width: 18px;
        height: 18px;
        font-size: 18px;
      }
      .step-body {
        display: grid;
        gap: 2px;
        min-width: 0;
      }
      .step-title {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        margin-bottom: 2px;
      }
      .step-meta {
        color: var(--app-text-muted);
        font-size: 0.75rem;
      }
      .step-result {
        margin-top: 4px;
        font-size: 0.8125rem;
        font-weight: 500;
      }
      .segmented {
        display: inline-flex;
        padding: 2px;
        border: 1px solid var(--app-border-color);
        border-radius: var(--app-radius);
        background: var(--app-surface-muted);
      }
      .segmented button {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 28px;
        padding: 0 10px;
        border: 0;
        border-radius: var(--app-radius-sm);
        background: transparent;
        color: var(--app-text-muted);
        font: inherit;
        font-size: 0.8125rem;
        cursor: pointer;
      }
      .segmented button.selected {
        background: var(--app-surface);
        box-shadow: var(--app-shadow);
        color: var(--app-text);
        font-weight: 600;
      }
      .segmented button:focus-visible {
        outline: 2px solid var(--app-primary);
      }
      .segmented .num {
        color: var(--app-text-subtle);
        font-size: 0.75rem;
      }
      .rollback {
        margin-left: 6px;
      }
      .detail-text {
        color: var(--app-text-muted);
        font-size: 0.8125rem;
      }
      .nowrap {
        white-space: nowrap;
      }
      .facts {
        display: grid;
        grid-template-columns: 110px 1fr;
        gap: 10px 12px;
        margin: 0;
      }
      .facts dt {
        color: var(--app-text-muted);
        font-size: 0.8125rem;
      }
      .facts dd {
        margin: 0;
        overflow-wrap: anywhere;
      }
      .sub {
        display: block;
        color: var(--app-text-subtle);
        font-size: 0.75rem;
      }
      .rules {
        display: grid;
        gap: 8px;
        margin: 0;
        padding: 0;
        list-style: none;
      }
      .rules li {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: 6px;
        padding: 8px 10px;
        border-radius: var(--app-radius-sm);
        background: var(--app-surface-muted);
      }
      .rule-type {
        font-weight: 600;
      }
      .rules code {
        padding: 0 6px;
        border: 1px solid var(--app-border-color);
        border-radius: 4px;
        background: var(--app-surface);
        font-size: 0.8125rem;
      }
      .activity {
        margin: 0;
        padding: 0;
        list-style: none;
      }
      .activity li {
        position: relative;
        padding: 0 0 14px 20px;
      }
      .activity li::before {
        position: absolute;
        top: 12px;
        bottom: 0;
        left: 4px;
        width: 2px;
        background: var(--app-border-color);
        content: '';
      }
      .activity li:last-child::before {
        display: none;
      }
      .activity-dot {
        position: absolute;
        top: 5px;
        left: 0;
        width: 10px;
        height: 10px;
        border-radius: 50%;
        background: var(--app-info-dot);
      }
      .activity li[data-event='PAUSED'] .activity-dot,
      .activity li[data-event='DEVICE_RETRIED'] .activity-dot {
        background: var(--app-warning-dot);
      }
      .activity li[data-event='COMPLETED'] .activity-dot,
      .activity li[data-event='STAGE_COMPLETED'] .activity-dot,
      .activity li[data-event='ROLLBACK_COMPLETED'] .activity-dot {
        background: var(--app-success-dot);
      }
      .activity li[data-event='ROLLBACK_FAILED'] .activity-dot {
        background: var(--app-danger-dot);
      }
      .activity p {
        margin: 0;
        font-size: 0.8125rem;
      }
      .danger-item {
        color: var(--app-danger-fg);
      }
      .danger-item mat-icon {
        color: inherit;
      }
      @media (max-width: 1100px) {
        .detail-layout {
          grid-template-columns: 1fr;
        }
      }
    `,
  ],
})
export class OtaUpdateDetailPageComponent implements OnInit, OnDestroy {
  private route = inject(ActivatedRoute);
  private api = inject(ApiService);
  private auth = inject(AuthService);
  private confirm = inject(ConfirmService);
  // The portal runs without Zone.js: after async updates, tell Angular to re-render.
  private cdr = inject(ChangeDetectorRef);

  readonly canWrite = this.auth.hasPermission('CAMPAIGN_WRITE');
  readonly canApprove = this.auth.hasPermission('RELEASE_APPROVE');
  private live = inject(LiveStreamService);
  private updates?: Subscription;

  readonly ruleTypes = RULE_TYPES;
  readonly operators = OPERATORS;
  readonly deviceFilters: Array<{ value: DeviceFilter; label: string }> = [
    { value: 'all', label: 'All' },
    { value: 'failed', label: 'Failed' },
    { value: 'active', label: 'In progress' },
  ];

  campaign: CampaignDetail | null = null;
  report: CampaignReport | null = null;
  loading = false;
  error = false;
  /** A background refresh failed: the data shown is from an earlier one. */
  stale = false;
  actionMessage = '';
  deviceFilter: DeviceFilter = 'all';

  ngOnInit(): void {
    this.loading = true;
    // Load once, then follow the campaign as firmware-api pushes its changes, so device
    // progress appears live. Only the first load reports failures with a message; a failed
    // stream shows the "connection lost" notice.
    this.loadCampaign();
    const campaignId = this.route.snapshot.paramMap.get('id');
    if (!campaignId) return;
    this.updates = this.live
      .watch<{
        campaign: CampaignDetail | null;
        report: CampaignReport | null;
      }>(`campaigns/${campaignId}/stream`)
      .subscribe((update) => {
        if (update.kind === 'unavailable') {
          this.stale = !!this.campaign;
        } else if (update.value.campaign && update.value.report) {
          this.campaign = update.value.campaign;
          this.report = update.value.report;
          this.loading = false;
          this.error = false;
          this.stale = false;
        }
        this.cdr.markForCheck();
      });
  }

  ngOnDestroy(): void {
    this.updates?.unsubscribe();
  }

  loadCampaign(background = false): void {
    const campaignId = this.route.snapshot.paramMap.get('id');
    if (!campaignId) {
      this.error = true;
      return;
    }
    const options = { silent: background };
    forkJoin({
      campaign: this.api.get<CampaignDetail>(`campaigns/${campaignId}`, undefined, options),
      report: this.api.get<CampaignReport>(`campaigns/${campaignId}/report`, undefined, options),
    }).subscribe({
      next: ({ campaign, report }) => {
        this.campaign = campaign;
        this.report = report;
        this.loading = false;
        this.error = false;
        this.stale = false;
        this.cdr.markForCheck();
      },
      error: () => {
        this.error = true;
        this.stale = background && !!this.campaign;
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
        FAILED_STATUSES.includes(device.status) &&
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

  get filteredDevices(): DeviceProgress[] {
    const devices = this.report?.deviceStatuses ?? [];
    return devices.filter((device) => this.matchesFilter(device, this.deviceFilter));
  }

  deviceCount(filterValue: DeviceFilter): number {
    return (this.report?.deviceStatuses ?? []).filter((device) =>
      this.matchesFilter(device, filterValue),
    ).length;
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

  campaignTone(status: string): StatusTone {
    return CAMPAIGN_TONES[status] ?? 'neutral';
  }

  deviceStatusLabel(status: string): string {
    return DEVICE_STATUS_LABELS[status] ?? status;
  }

  /** "Waiting for its stage" is normal, not a warning. */
  deviceTone(status: string): StatusTone {
    return status === 'PENDING' ? 'neutral' : statusTone(status);
  }

  stageStateLabel(state?: string): string {
    if (state === 'COMPLETED') return 'Finished';
    if (state === 'IN_PROGRESS') return 'Running';
    return 'Not started';
  }

  stageTone(state?: string): StatusTone {
    if (state === 'COMPLETED') return 'success';
    if (state === 'IN_PROGRESS') return 'info';
    return 'neutral';
  }

  rollbackLabel(status: string): string {
    if (status === 'SUCCESS') return 'Rolled back';
    if (status === 'FAILED') return 'Rollback failed';
    return 'Rolling back…';
  }

  rollbackTone(status: string): StatusTone {
    if (status === 'SUCCESS') return 'success';
    if (status === 'FAILED') return 'danger';
    return 'warning';
  }

  describe(entry: AuditEntry): string {
    const d = entry.details ?? {};
    switch (entry.eventType) {
      case 'CREATED':
        return `Campaign created for v${d['version'] ?? '?'}`;
      case 'APPROVED':
        return 'Rollout approved';
      case 'CANCELLED':
        return d['reason'] ? `Campaign cancelled: ${d['reason']}` : 'Campaign cancelled';
      case 'STARTED':
        // Entries written before APPROVED existed recorded approval as STARTED.
        return d['approved']
          ? 'Rollout approved'
          : `Rollout started: ${d['targetDevices']} devices matched`;
      case 'STAGE_STARTED':
        return `Stage "${d['stage']}" started: update sent to ${d['devices']} devices`;
      case 'STAGE_COMPLETED':
        return `Stage "${d['stage']}" finished: ${d['succeeded']}/${d['devices']} updated`;
      case 'PAUSED':
        // Entries written before CANCELLED existed recorded cancellation as PAUSED.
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
    this.confirm
      .confirm({
        title: 'Cancel this campaign?',
        message: 'Devices not yet updated will not receive it. This cannot be undone.',
        confirmLabel: 'Cancel campaign',
        destructive: true,
      })
      .pipe(filter(Boolean))
      .subscribe(() => this.act('cancel'));
  }

  retry(): void {
    this.act('retry', { deviceIds: [] });
  }

  rollback(): void {
    this.confirm
      .confirm({
        title: 'Roll back failed devices?',
        message:
          'Devices that failed to update are sent the previous approved firmware of their model.',
        confirmLabel: 'Roll back',
        destructive: true,
      })
      .pipe(filter(Boolean))
      .subscribe(() => this.act('rollback', { deviceIds: [] }));
  }

  private matchesFilter(device: DeviceProgress, filterValue: DeviceFilter): boolean {
    if (filterValue === 'failed') return FAILED_STATUSES.includes(device.status);
    if (filterValue === 'active') return ACTIVE_STATUSES.includes(device.status);
    return true;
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
