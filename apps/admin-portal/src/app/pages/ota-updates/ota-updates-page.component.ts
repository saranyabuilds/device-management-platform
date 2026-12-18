import { DatePipe } from '@angular/common';
import { ChangeDetectorRef, Component, inject, OnDestroy, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatTooltipModule } from '@angular/material/tooltip';
import { Router, RouterLink } from '@angular/router';
import { AuthService } from '../../core/auth/auth.service';
import { Subscription } from 'rxjs';
import { ApiService } from '../../core/http/api.service';
import { LiveStreamService } from '../../core/http/live-stream.service';
import { MaterialModule } from '../../shared/material/material.module';
import {
  PageHeaderComponent,
  RelativeTimePipe,
  StatePanelComponent,
  StatusBadgeComponent,
  StatusTone,
} from '../../shared/ui';
import {
  CAMPAIGN_STATUS_LABELS,
  CAMPAIGN_TONES,
  labelFor,
  OPERATORS,
  RULE_TYPES,
} from './campaign-labels';

interface CampaignSummary {
  id: string;
  name: string;
  description?: string;
  status: string;
  firmwareId: string;
  scheduleAt?: string;
  createdAt?: string;
  updatedAt?: string;
  targetRules?: Array<{ ruleType: string; operator: string; value: string }>;
  stages?: Array<{ stageNumber: number; stageName: string; devicePercentage: number }>;
  metadata?: { pauseReason?: string } & Record<string, unknown>;
}

/** Order of the status tabs: what needs attention first. */
const STATUS_ORDER = [
  'ACTIVE',
  'PAUSED',
  'PENDING_APPROVAL',
  'SCHEDULED',
  'DRAFT',
  'COMPLETED',
  'CANCELLED',
];

@Component({
  imports: [
    DatePipe,
    FormsModule,
    MaterialModule,
    MatTooltipModule,
    PageHeaderComponent,
    RelativeTimePipe,
    RouterLink,
    StatePanelComponent,
    StatusBadgeComponent,
  ],
  selector: 'app-ota-updates-page',
  template: `
    <app-page-header
      title="OTA Updates"
      subtitle="Define and manage firmware rollout campaigns."
      [breadcrumbs]="[{ label: 'Software' }, { label: 'OTA Updates' }]"
    >
      @if (lastUpdated) {
        <span class="refresh-note" [class.refresh-note--stale]="stale">
          {{ stale ? 'Connection lost · ' : '' }}Updated {{ lastUpdated | date: 'mediumTime' }}
        </span>
      }
      <button mat-stroked-button type="button" (click)="loadCampaigns()" [disabled]="loading">
        <mat-icon>refresh</mat-icon>
        <span>Refresh</span>
      </button>
      @if (canWrite) {
        <button mat-flat-button type="button" (click)="createCampaign()">
          <mat-icon>add</mat-icon>
          <span>Create Campaign</span>
        </button>
      }
    </app-page-header>

    <section class="surface-panel surface-panel--flush">
      @if (loading && !campaigns.length) {
        <app-state-panel kind="loading" title="Loading campaigns..." />
      } @else if (error && !campaigns.length) {
        <app-state-panel
          kind="error"
          title="Unable to load campaigns."
          message="The campaign service did not respond. Try again in a moment."
        >
          <button mat-stroked-button type="button" (click)="loadCampaigns()">Retry</button>
        </app-state-panel>
      } @else if (campaigns.length > 0) {
        <div class="panel-toolbar list-toolbar">
          <div class="status-tabs" role="group" aria-label="Filter by status">
            <button
              type="button"
              class="status-tab"
              [class.status-tab--active]="statusFilter === ''"
              [attr.aria-pressed]="statusFilter === ''"
              (click)="statusFilter = ''"
            >
              All <span class="count">{{ campaigns.length }}</span>
            </button>
            @for (tab of statusTabs; track tab.status) {
              <button
                type="button"
                class="status-tab"
                [class.status-tab--active]="statusFilter === tab.status"
                [attr.aria-pressed]="statusFilter === tab.status"
                [attr.data-tone]="statusTone(tab.status)"
                (click)="statusFilter = tab.status"
              >
                <span class="tab-dot" aria-hidden="true"></span>
                {{ statusLabel(tab.status) }} <span class="count">{{ tab.count }}</span>
              </button>
            }
          </div>
          <label class="search">
            <mat-icon aria-hidden="true">search</mat-icon>
            <input
              type="search"
              name="campaignSearch"
              placeholder="Search campaigns"
              aria-label="Search campaigns by name"
              [(ngModel)]="search"
            />
          </label>
        </div>

        @if (visibleCampaigns.length) {
          <div class="table-scroll">
            <table class="data-table campaign-table">
              <thead>
                <tr>
                  <th scope="col">Campaign</th>
                  <th scope="col">Status</th>
                  <th scope="col">Firmware</th>
                  <th scope="col">Targets</th>
                  <th scope="col">Stages</th>
                  <th scope="col">Start time</th>
                  <th scope="col">Last activity</th>
                  <th scope="col" class="cell-actions"><span class="sr-only">Open</span></th>
                </tr>
              </thead>
              <tbody>
                @for (campaign of visibleCampaigns; track campaign.id) {
                  <tr>
                    <td class="campaign-cell">
                      <a class="campaign-link" [routerLink]="['/ota-updates', campaign.id]">{{
                        campaign.name
                      }}</a>
                      <span class="sub">{{ campaign.description || 'No description' }}</span>
                    </td>
                    <td class="status-cell">
                      <app-status-badge
                        [status]="campaign.status"
                        [label]="statusLabel(campaign.status)"
                        [tone]="statusTone(campaign.status)"
                      />
                      @if (campaign.status === 'PAUSED' && campaign.metadata?.pauseReason) {
                        <span
                          class="sub warn"
                          [matTooltip]="campaign.metadata?.pauseReason ?? ''"
                          >{{ campaign.metadata?.pauseReason }}</span
                        >
                      }
                    </td>
                    <td>
                      <span class="mono">{{
                        firmwareNames[campaign.firmwareId] || shortId(campaign.firmwareId)
                      }}</span>
                    </td>
                    <td>
                      @if (campaign.targetRules?.length) {
                        <span [matTooltip]="allRules(campaign)">{{
                          ruleSummary(campaign.targetRules![0])
                        }}</span>
                        @if (campaign.targetRules!.length > 1) {
                          <span class="more">+{{ campaign.targetRules!.length - 1 }}</span>
                        }
                      } @else {
                        <span class="muted">All devices</span>
                      }
                    </td>
                    <td>
                      <span class="stage-chain">
                        @for (stage of campaign.stages ?? []; track stage.stageNumber) {
                          <span class="stage-pill"
                            >{{ stage.stageName }} <b>{{ stage.devicePercentage }}%</b></span
                          >
                        } @empty {
                          <span class="muted">–</span>
                        }
                      </span>
                    </td>
                    <td class="nowrap">
                      @if (campaign.scheduleAt) {
                        {{ campaign.scheduleAt | date: 'MMM d, y, h:mm a' }}
                        <span class="sub">{{ campaign.scheduleAt | relativeTime }}</span>
                      } @else {
                        <span class="muted">Not set</span>
                      }
                    </td>
                    <td
                      class="nowrap muted"
                      [matTooltip]="(campaign.updatedAt | date: 'medium') ?? ''"
                    >
                      {{ campaign.updatedAt | relativeTime: '–' }}
                    </td>
                    <td class="cell-actions">
                      <a
                        mat-icon-button
                        [routerLink]="['/ota-updates', campaign.id]"
                        [attr.aria-label]="'Open ' + campaign.name"
                      >
                        <mat-icon>chevron_right</mat-icon>
                      </a>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        } @else {
          <app-state-panel
            icon="filter_alt_off"
            title="No campaigns match."
            message="Try another status or search."
          >
            <button mat-stroked-button type="button" (click)="clearFilters()">Clear filters</button>
          </app-state-panel>
        }
        <div class="panel-footer list-footer">
          Showing {{ visibleCampaigns.length }} of {{ campaigns.length }} campaigns
        </div>
      } @else {
        <app-state-panel
          icon="system_update_alt"
          title="No campaigns found."
          message="Create a campaign to roll out approved firmware to a group of devices in stages."
        >
          @if (canWrite) {
            <button mat-flat-button type="button" (click)="createCampaign()">
              <mat-icon>add</mat-icon>
              <span>Create Campaign</span>
            </button>
          }
        </app-state-panel>
      }
    </section>
  `,
  styles: [
    `
      .refresh-note {
        color: var(--app-text-muted);
        font-size: 0.8125rem;
      }
      .refresh-note--stale {
        color: var(--app-danger-fg);
      }
      .list-toolbar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }
      .status-tabs {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .status-tab {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 32px;
        padding: 0 12px;
        border: 1px solid var(--app-border-color);
        border-radius: 999px;
        background: var(--app-surface);
        color: var(--app-text-muted);
        font: inherit;
        font-size: 0.8125rem;
        font-weight: 500;
        cursor: pointer;
        --dot: var(--app-neutral-dot);
      }
      .status-tab[data-tone='info'] {
        --dot: var(--app-info-dot);
      }
      .status-tab[data-tone='warning'] {
        --dot: var(--app-warning-dot);
      }
      .status-tab[data-tone='success'] {
        --dot: var(--app-success-dot);
      }
      .status-tab:hover {
        border-color: var(--app-border-strong);
        color: var(--app-text);
      }
      .status-tab:focus-visible {
        outline: 2px solid var(--app-primary);
        outline-offset: 1px;
      }
      .status-tab--active {
        border-color: var(--app-primary);
        background: var(--app-primary-soft);
        color: var(--app-primary-strong);
      }
      .tab-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: var(--dot);
      }
      .count {
        min-width: 20px;
        padding: 0 6px;
        border-radius: 999px;
        background: var(--app-neutral-bg);
        color: var(--app-neutral-fg);
        font-size: 0.6875rem;
        font-weight: 600;
        line-height: 18px;
        text-align: center;
      }
      .status-tab--active .count {
        background: var(--app-primary);
        color: #fff;
      }
      .search {
        display: flex;
        align-items: center;
        gap: 6px;
        width: min(280px, 100%);
        height: 36px;
        padding: 0 10px;
        border: 1px solid var(--app-border-color);
        border-radius: var(--app-radius);
        color: var(--app-text-subtle);
      }
      .search:focus-within {
        border-color: var(--app-primary);
        box-shadow: 0 0 0 3px var(--app-primary-soft);
      }
      .search mat-icon {
        width: 20px;
        height: 20px;
        font-size: 20px;
      }
      .search input {
        flex: 1;
        min-width: 0;
        border: 0;
        outline: 0;
        background: transparent;
        color: var(--app-text);
        font: inherit;
      }
      .campaign-table {
        min-width: 1100px;
      }
      .campaign-cell,
      .status-cell {
        max-width: 280px;
      }
      .campaign-link {
        font-weight: 600;
      }
      .sub {
        display: block;
        overflow: hidden;
        margin-top: 2px;
        color: var(--app-text-subtle);
        font-size: 0.75rem;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sub.warn {
        max-width: 240px;
        color: var(--app-warning-fg);
      }
      .more {
        margin-left: 6px;
        padding: 0 6px;
        border-radius: 999px;
        background: var(--app-neutral-bg);
        color: var(--app-neutral-fg);
        font-size: 0.6875rem;
        font-weight: 600;
      }
      .stage-chain {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
      }
      .stage-pill {
        padding: 1px 8px;
        border: 1px solid var(--app-border-color);
        border-radius: var(--app-radius-sm);
        background: var(--app-surface-muted);
        font-size: 0.75rem;
        white-space: nowrap;
      }
      .stage-pill b {
        font-weight: 600;
      }
      .nowrap {
        white-space: nowrap;
      }
      .list-footer {
        color: var(--app-text-muted);
        font-size: 0.8125rem;
      }
    `,
  ],
})
export class OtaUpdatesPageComponent implements OnInit, OnDestroy {
  private api = inject(ApiService);
  private auth = inject(AuthService);
  private router = inject(Router);
  // The portal runs without Zone.js: after async updates, tell Angular to re-render.
  private cdr = inject(ChangeDetectorRef);

  readonly canWrite = this.auth.hasPermission('CAMPAIGN_WRITE');
  private live = inject(LiveStreamService);
  private updates: Subscription | null = null;

  campaigns: CampaignSummary[] = [];
  firmwareNames: Record<string, string> = {};
  loading = false;
  error = false;
  /** A background refresh failed: the list shown is from an earlier one. */
  stale = false;
  lastUpdated: Date | null = null;
  statusFilter = '';
  search = '';

  ngOnInit(): void {
    this.loadCampaigns();
    // firmware-api pushes the list whenever a campaign changes; failures here show no message.
    this.updates = this.live.watch<CampaignSummary[]>('campaigns/stream').subscribe((update) => {
      if (update.kind === 'value') this.showCampaigns(update.value);
      else {
        this.stale = true;
        this.cdr.markForCheck();
      }
    });
    this.api
      .getFirmwareCatalog<Array<{ id: string; modelId: string; version: string }>>()
      .subscribe({
        next: (catalog) => {
          this.firmwareNames = Object.fromEntries(
            catalog.map((fw) => [fw.id, `${fw.modelId} v${fw.version}`]),
          );
          this.cdr.markForCheck();
        },
      });
  }

  ngOnDestroy(): void {
    this.updates?.unsubscribe();
  }

  /** One tab per status present, in STATUS_ORDER, then any status not listed there. */
  get statusTabs(): Array<{ status: string; count: number }> {
    const counts = new Map<string, number>();
    for (const campaign of this.campaigns) {
      counts.set(campaign.status, (counts.get(campaign.status) ?? 0) + 1);
    }
    const order = [...STATUS_ORDER, ...[...counts.keys()].filter((s) => !STATUS_ORDER.includes(s))];
    return order
      .filter((status) => counts.has(status))
      .map((status) => ({ status, count: counts.get(status) ?? 0 }));
  }

  get visibleCampaigns(): CampaignSummary[] {
    const term = this.search.trim().toLowerCase();
    return this.campaigns.filter(
      (campaign) =>
        (!this.statusFilter || campaign.status === this.statusFilter) &&
        (!term ||
          campaign.name.toLowerCase().includes(term) ||
          (campaign.description ?? '').toLowerCase().includes(term)),
    );
  }

  clearFilters(): void {
    this.statusFilter = '';
    this.search = '';
  }

  statusLabel(status: string): string {
    return CAMPAIGN_STATUS_LABELS[status] ?? status;
  }

  statusTone(status: string): StatusTone {
    return CAMPAIGN_TONES[status] ?? 'neutral';
  }

  ruleSummary(rule: { ruleType: string; operator: string; value: string }): string {
    return `${labelFor(RULE_TYPES, rule.ruleType)} ${labelFor(OPERATORS, rule.operator)} ${rule.value}`;
  }

  allRules(campaign: CampaignSummary): string {
    return (campaign.targetRules ?? []).map((rule) => this.ruleSummary(rule)).join(' · and ');
  }

  shortId(id: string): string {
    return id ? id.slice(0, 8) : '–';
  }

  loadCampaigns(background = false): void {
    if (!background) {
      this.loading = true;
      this.error = false;
    }
    this.api.get<CampaignSummary[]>('campaigns', undefined, { silent: background }).subscribe({
      next: (campaigns) => this.showCampaigns(campaigns),
      error: () => {
        if (background) {
          this.stale = true;
        } else {
          this.error = true;
        }
        this.loading = false;
        this.cdr.markForCheck();
      },
    });
  }

  private showCampaigns(campaigns: CampaignSummary[]): void {
    this.campaigns = campaigns;
    this.loading = false;
    this.error = false;
    this.stale = false;
    this.lastUpdated = new Date();
    this.cdr.markForCheck();
  }

  createCampaign(): void {
    this.router.navigate(['/ota-updates/new']);
  }
}
