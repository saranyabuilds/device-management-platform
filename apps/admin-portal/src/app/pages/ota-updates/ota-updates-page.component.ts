import { DatePipe, NgForOf, NgIf } from '@angular/common';
import { ChangeDetectorRef, Component, inject, OnInit } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { ApiService } from '../../core/http/api.service';
import { MaterialModule } from '../../shared/material/material.module';
import { CAMPAIGN_STATUS_LABELS } from './campaign-labels';

interface CampaignSummary {
  id: string;
  name: string;
  status: string;
  firmwareId: string;
  scheduleAt?: string;
}

@Component({
  imports: [DatePipe, MaterialModule, NgIf, NgForOf, RouterLink],
  selector: 'app-ota-updates-page',
  template: `
    <section class="page-header">
      <h1>OTA Updates</h1>
      <p>Define and manage rollout campaigns.</p>
    </section>

    <section class="surface-panel">
      <button mat-flat-button color="primary" (click)="createCampaign()">
        <mat-icon>add</mat-icon>
        <span>Create Campaign</span>
      </button>
    </section>

    <section class="surface-panel" *ngIf="loading">
      <div class="state-panel">
        <mat-spinner diameter="32"></mat-spinner>
        <span>Loading campaigns...</span>
      </div>
    </section>

    <section class="surface-panel" *ngIf="!loading && error">
      <div class="state-panel">
        <span>Unable to load campaigns.</span>
        <button mat-button color="primary" (click)="loadCampaigns()">Retry</button>
      </div>
    </section>

    <section class="surface-panel" *ngIf="!loading && !error">
      <ng-container *ngIf="campaigns.length > 0; else noCampaigns">
        <table class="inventory-table">
          <thead>
            <tr>
              <th>Campaign</th>
              <th>Status</th>
              <th>Firmware</th>
              <th>Start time</th>
            </tr>
          </thead>
          <tbody>
            <tr *ngFor="let campaign of campaigns">
              <td>
                <a [routerLink]="['/ota-updates', campaign.id]">{{ campaign.name }}</a>
              </td>
              <td>{{ statusLabel(campaign.status) }}</td>
              <td>{{ firmwareNames[campaign.firmwareId] || campaign.firmwareId }}</td>
              <td>
                {{ campaign.scheduleAt ? (campaign.scheduleAt | date: 'medium') : 'Not set' }}
              </td>
            </tr>
          </tbody>
        </table>
      </ng-container>
      <ng-template #noCampaigns>
        <div class="state-panel">
          <span>No campaigns found.</span>
        </div>
      </ng-template>
    </section>
  `,
  styles: [
    `
      .surface-panel {
        margin-bottom: 16px;
        padding: 16px;
      }
      .state-panel {
        align-items: center;
        display: flex;
        gap: 12px;
        justify-content: center;
        min-height: 140px;
      }
      .inventory-table {
        border-collapse: collapse;
        width: 100%;
      }
      .inventory-table th,
      .inventory-table td {
        border-bottom: 1px solid rgba(0, 0, 0, 0.08);
        padding: 12px;
        text-align: left;
      }
      .inventory-table th {
        text-transform: uppercase;
        color: rgba(0, 0, 0, 0.62);
        font-size: 12px;
      }
    `,
  ],
})
export class OtaUpdatesPageComponent implements OnInit {
  campaigns: CampaignSummary[] = [];
  firmwareNames: Record<string, string> = {};
  // The portal runs without Zone.js: after async updates, tell Angular to re-render.
  private cdr = inject(ChangeDetectorRef);
  loading = false;
  error = false;

  constructor(
    private api: ApiService,
    private router: Router,
  ) {}

  ngOnInit(): void {
    this.loadCampaigns();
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

  statusLabel(status: string): string {
    return CAMPAIGN_STATUS_LABELS[status] ?? status;
  }

  loadCampaigns(): void {
    this.loading = true;
    this.error = false;
    this.api.get<CampaignSummary[]>('campaigns').subscribe({
      next: (campaigns) => {
        this.campaigns = campaigns;
        this.loading = false;
        this.cdr.markForCheck();
      },
      error: () => {
        this.error = true;
        this.loading = false;
        this.cdr.markForCheck();
      },
    });
  }

  createCampaign(): void {
    this.router.navigate(['/ota-updates/new']);
  }
}
