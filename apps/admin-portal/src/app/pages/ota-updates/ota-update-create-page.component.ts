import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectorRef, Component, inject, OnInit } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { ApiService } from '../../core/http/api.service';
import { MaterialModule } from '../../shared/material/material.module';
import { PageHeaderComponent } from '../../shared/ui';
import { labelFor, OPERATORS, Option, PAUSE_CONDITIONS, RULE_TYPES } from './campaign-labels';

interface TargetRule {
  ruleType: string;
  operator: string;
  value: string;
}

interface Stage {
  stageNumber: number;
  stageName: string;
  devicePercentage: number;
  pauseCondition: string;
}

interface FirmwareOption {
  id: string;
  modelId: string;
  version: string;
  isApproved: boolean;
}

@Component({
  imports: [FormsModule, MaterialModule, PageHeaderComponent],
  selector: 'app-ota-update-create-page',
  template: `
    <app-page-header
      title="Create campaign"
      subtitle="Roll out an approved firmware build to a chosen set of devices, in stages, with automatic safety checks."
      [breadcrumbs]="[
        { label: 'Software' },
        { label: 'OTA Updates', route: '/ota-updates' },
        { label: 'New campaign' },
      ]"
    />

    <section class="surface-panel">
      <form (ngSubmit)="submit()" #campaignForm="ngForm">
        <!-- 1. Campaign details -->
        <section class="section-block">
          <h3>1. Campaign details</h3>
          <p class="section-help">What is being rolled out, and when.</p>
          <div class="form-grid">
            <mat-form-field appearance="outline">
              <mat-label>Campaign name</mat-label>
              <input
                matInput
                name="name"
                [(ngModel)]="campaign.name"
                placeholder="SENSOR-HUB-X1 v2.1.0 rollout"
                required
              />
              <mat-hint>Shown in the campaign list</mat-hint>
            </mat-form-field>

            <mat-form-field appearance="outline">
              <mat-label>Firmware to deploy</mat-label>
              <mat-select
                name="firmwareId"
                [(ngModel)]="campaign.firmwareId"
                (selectionChange)="onFirmwareSelected()"
                required
              >
                @for (fw of approvedFirmware; track fw.id) {
                  <mat-option [value]="fw.id"> {{ fw.modelId }} · v{{ fw.version }} </mat-option>
                }
              </mat-select>
              @if (approvedFirmware.length) {
                <mat-hint>Only approved firmware can be deployed</mat-hint>
              } @else if (firmwareLoaded) {
                <mat-hint class="warn-text">
                  No approved firmware yet. Upload and approve one on the Firmware page.
                </mat-hint>
              }
            </mat-form-field>

            <mat-form-field appearance="outline" class="full-width">
              <mat-label>Description (optional)</mat-label>
              <textarea
                matInput
                name="description"
                rows="2"
                [(ngModel)]="campaign.description"
                placeholder="Why this rollout is happening, e.g. fixes battery drain on idle"
              ></textarea>
            </mat-form-field>

            <mat-form-field appearance="outline">
              <mat-label>Rollout start time</mat-label>
              <input
                matInput
                type="datetime-local"
                name="scheduleAt"
                [(ngModel)]="scheduleAtLocal"
                required
              />
              <mat-hint>Your local time. The rollout starts automatically at this time.</mat-hint>
            </mat-form-field>

            <div class="checkbox-cell">
              <mat-checkbox name="triggerOnApproval" [(ngModel)]="campaign.triggerOnApproval">
                Require approval before the rollout can start
              </mat-checkbox>
              <span class="field-help">
                A release manager must click Approve on the campaign page first.
              </span>
            </div>
          </div>
        </section>

        <mat-divider></mat-divider>

        <!-- 2. Target devices -->
        <section class="section-block">
          <h3>2. Target devices</h3>
          <p class="section-help">
            Which devices receive this update. Add one or more rules; a device must match all of
            them.
          </p>
          <div class="rule-grid">
            <mat-form-field appearance="outline">
              <mat-label>Match devices by</mat-label>
              <mat-select name="ruleType" [(ngModel)]="newRule.ruleType">
                @for (type of ruleTypes; track type.value) {
                  <mat-option [value]="type.value">{{ type.label }}</mat-option>
                }
              </mat-select>
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>Condition</mat-label>
              <mat-select name="operator" [(ngModel)]="newRule.operator">
                @for (op of operators; track op.value) {
                  <mat-option [value]="op.value">{{ op.label }}</mat-option>
                }
              </mat-select>
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>Value</mat-label>
              <input matInput name="ruleValue" [(ngModel)]="newRule.value" />
              <mat-hint>{{ ruleHint(newRule.ruleType) }}</mat-hint>
            </mat-form-field>
            <div class="button-row">
              <button
                mat-stroked-button
                color="primary"
                type="button"
                (click)="addRule()"
                [disabled]="!newRule.value"
              >
                <mat-icon>add</mat-icon>
                Add rule
              </button>
            </div>
          </div>

          @if (campaign.targetRules.length > 0) {
            <table class="detail-table">
              <thead>
                <tr>
                  <th>Match devices by</th>
                  <th>Condition</th>
                  <th>Value</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                @for (rule of campaign.targetRules; track $index; let i = $index) {
                  <tr>
                    <td>{{ labelFor(ruleTypes, rule.ruleType) }}</td>
                    <td>{{ labelFor(operators, rule.operator) }}</td>
                    <td>{{ rule.value }}</td>
                    <td>
                      <button
                        mat-icon-button
                        type="button"
                        (click)="removeRule(i)"
                        aria-label="Remove rule"
                      >
                        <mat-icon>delete</mat-icon>
                      </button>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          } @else {
            <p class="empty-hint">No rules yet. Add at least one rule.</p>
          }
        </section>

        <mat-divider></mat-divider>

        <!-- 3. Rollout stages -->
        <section class="section-block">
          <h3>3. Rollout stages</h3>
          <p class="section-help">
            Update a small share of devices first, then widen the rollout. Percentages are a running
            total, for example Pilot 10%, Early 50%, Full 100%. The last stage always covers every
            remaining device.
          </p>
          <div class="rule-grid">
            <mat-form-field appearance="outline">
              <mat-label>Stage name</mat-label>
              <input matInput name="stageName" [(ngModel)]="newStage.stageName" />
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>Devices updated by end of stage (%)</mat-label>
              <input
                matInput
                type="number"
                name="devicePercentage"
                [(ngModel)]="newStage.devicePercentage"
                min="1"
                max="100"
              />
              <mat-hint
                >Running total: by the end of this stage, this % of targeted devices are
                updated</mat-hint
              >
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>Before the next stage</mat-label>
              <mat-select name="pauseCondition" [(ngModel)]="newStage.pauseCondition">
                @for (cond of pauseConditions; track cond.value) {
                  <mat-option [value]="cond.value">{{ cond.label }}</mat-option>
                }
              </mat-select>
            </mat-form-field>
            <div class="button-row">
              <button
                mat-stroked-button
                color="primary"
                type="button"
                (click)="addStage()"
                [disabled]="!newStage.stageName || !validPercentage(newStage.devicePercentage)"
              >
                <mat-icon>add</mat-icon>
                Add stage
              </button>
            </div>
          </div>

          @if (campaign.stages.length > 0) {
            <table class="detail-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Stage name</th>
                  <th>Devices</th>
                  <th>Before the next stage</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                @for (stage of campaign.stages; track $index; let i = $index) {
                  <tr>
                    <td>{{ stage.stageNumber }}</td>
                    <td>{{ stage.stageName }}</td>
                    <td>{{ stage.devicePercentage }}%</td>
                    <td>{{ labelFor(pauseConditions, stage.pauseCondition) }}</td>
                    <td>
                      <button
                        mat-icon-button
                        type="button"
                        (click)="removeStage(i)"
                        aria-label="Remove stage"
                      >
                        <mat-icon>delete</mat-icon>
                      </button>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          } @else {
            <p class="empty-hint">No stages yet. Add at least one stage.</p>
          }
        </section>

        <mat-divider></mat-divider>

        <!-- 4. Failure handling -->
        <section class="section-block">
          <h3>4. If devices fail to update</h3>
          <p class="section-help">Retry rules for individual devices.</p>
          <div class="form-grid">
            <div class="checkbox-cell full-width">
              <mat-checkbox name="enableAutoRetry" [(ngModel)]="campaign.enableAutoRetry">
                Retry failed devices
              </mat-checkbox>
            </div>
            <mat-form-field appearance="outline">
              <mat-label>Maximum retries per device</mat-label>
              <input
                matInput
                type="number"
                name="retryAttempts"
                [(ngModel)]="campaign.retryAttempts"
                [disabled]="!campaign.enableAutoRetry"
                min="1"
                max="5"
              />
              <mat-hint>1–5. After this, the device is marked permanently failed.</mat-hint>
            </mat-form-field>
            <mat-form-field appearance="outline">
              <mat-label>Wait between retries (seconds)</mat-label>
              <input
                matInput
                type="number"
                name="retryDelaySeconds"
                [(ngModel)]="campaign.retryDelaySeconds"
                [disabled]="!campaign.enableAutoRetry"
                min="60"
              />
              <mat-hint>Minimum 60. 3600 = 1 hour.</mat-hint>
            </mat-form-field>
          </div>
        </section>

        <!-- 5. Safety -->
        <section class="section-block">
          <h3>5. Safety: stop a bad rollout</h3>
          <p class="section-help">Protects the fleet if this firmware turns out to be faulty.</p>
          <div class="form-grid">
            <mat-form-field appearance="outline">
              <mat-label>Pause rollout when failures reach (%)</mat-label>
              <input
                matInput
                type="number"
                name="pauseOnErrorRate"
                [(ngModel)]="campaign.pauseOnErrorRate"
                min="1"
                max="100"
              />
              <mat-hint>Share of targeted devices that failed to update</mat-hint>
            </mat-form-field>
            <div class="checkbox-cell">
              <mat-checkbox name="autoRollback" [(ngModel)]="campaign.autoRollback">
                When paused, roll failed devices back to the previous firmware
              </mat-checkbox>
              <span class="field-help">
                Uses the previous approved version of the same model.
              </span>
            </div>
          </div>
        </section>

        @if (errorMessage) {
          <p class="error-text">{{ errorMessage }}</p>
        }

        <div class="action-row">
          <button mat-flat-button color="primary" type="submit" [disabled]="!canSubmit()">
            {{ submitting ? 'Creating…' : 'Create campaign' }}
          </button>
          <button mat-button type="button" (click)="cancel()">Cancel</button>
          @if (!canSubmit() && !submitting) {
            <span class="field-help"> Complete: {{ missingItems().join(', ') }} </span>
          }
        </div>
      </form>
    </section>
  `,
  styles: [
    `
      .surface-panel {
        padding: 16px;
      }
      .page-header {
        margin-bottom: 16px;
      }
      .form-grid {
        display: grid;
        gap: 20px 16px;
        grid-template-columns: repeat(2, minmax(200px, 1fr));
        margin-bottom: 8px;
      }
      .rule-grid {
        display: grid;
        gap: 20px 16px;
        grid-template-columns: repeat(3, minmax(160px, 1fr)) auto;
        align-items: start;
      }
      .full-width {
        grid-column: 1 / -1;
      }
      .checkbox-cell {
        display: flex;
        flex-direction: column;
        justify-content: center;
        gap: 2px;
      }
      .button-row {
        display: flex;
        align-items: center;
        min-height: 56px;
      }
      .action-row {
        display: flex;
        gap: 12px;
        align-items: center;
        margin-top: 8px;
      }
      .section-block {
        margin: 24px 0;
      }
      .section-block h3 {
        margin-bottom: 4px;
      }
      .section-help {
        margin: 0 0 16px;
        color: rgba(0, 0, 0, 0.62);
      }
      .field-help,
      .empty-hint {
        color: rgba(0, 0, 0, 0.62);
        font-size: 12px;
      }
      .checkbox-cell .field-help {
        padding-left: 40px;
      }
      .warn-text,
      .error-text {
        color: #b3261e;
      }
      .detail-table {
        border-collapse: collapse;
        width: 100%;
        margin-top: 12px;
      }
      .detail-table th,
      .detail-table td {
        border-bottom: 1px solid rgba(0, 0, 0, 0.08);
        padding: 8px 12px;
        text-align: left;
      }
      .detail-table th {
        text-transform: uppercase;
        color: rgba(0, 0, 0, 0.62);
        font-size: 12px;
      }
    `,
  ],
})
export class OtaUpdateCreatePageComponent implements OnInit {
  readonly ruleTypes = RULE_TYPES;
  readonly operators = OPERATORS;
  readonly pauseConditions = PAUSE_CONDITIONS;

  campaign = {
    name: '',
    description: '',
    firmwareId: '',
    targetRules: [] as TargetRule[],
    stages: [] as Stage[],
    triggerOnApproval: false,
    enableAutoRetry: true,
    retryAttempts: 3,
    retryDelaySeconds: 3600,
    pauseOnErrorRate: 10,
    autoRollback: false,
  };

  approvedFirmware: FirmwareOption[] = [];
  firmwareLoaded = false;
  scheduleAtLocal = '';
  newRule: TargetRule = { ruleType: 'model', operator: '=', value: '' };
  newStage: Stage = this.blankStage();
  submitting = false;
  errorMessage = '';
  // The portal runs without Zone.js: after async updates, tell Angular to re-render.
  private cdr = inject(ChangeDetectorRef);
  private api = inject(ApiService);
  private router = inject(Router);

  ngOnInit(): void {
    this.api.getFirmwareCatalog<FirmwareOption[]>().subscribe({
      next: (catalog) => {
        this.approvedFirmware = catalog.filter((fw) => fw.isApproved);
        this.firmwareLoaded = true;
        this.cdr.markForCheck();
      },
      error: () => {
        this.firmwareLoaded = true;
        this.cdr.markForCheck();
      },
    });
  }

  /** Pre-fill a "Device model equals <model>" rule for the chosen firmware. */
  onFirmwareSelected(): void {
    const firmware = this.selectedFirmware();
    if (!firmware) return;
    const hasModelRule = this.campaign.targetRules.some((rule) => rule.ruleType === 'model');
    if (!hasModelRule) {
      this.campaign.targetRules.push({ ruleType: 'model', operator: '=', value: firmware.modelId });
    }
    if (!this.campaign.name) {
      this.campaign.name = `${firmware.modelId} v${firmware.version} rollout`;
    }
  }

  ruleHint(ruleType: string): string {
    return RULE_TYPES.find((type) => type.value === ruleType)?.hint ?? '';
  }

  labelFor(options: Option[], value: string): string {
    return labelFor(options, value);
  }

  validPercentage(value: number): boolean {
    return Number(value) >= 1 && Number(value) <= 100;
  }

  addRule(): void {
    if (!this.newRule.ruleType || !this.newRule.operator || !this.newRule.value.trim()) {
      return;
    }
    this.campaign.targetRules.push({ ...this.newRule, value: this.newRule.value.trim() });
    this.newRule = { ruleType: 'model', operator: '=', value: '' };
  }

  removeRule(index: number): void {
    this.campaign.targetRules.splice(index, 1);
  }

  addStage(): void {
    if (!this.newStage.stageName || !this.validPercentage(this.newStage.devicePercentage)) {
      return;
    }
    this.campaign.stages.push({
      ...this.newStage,
      devicePercentage: Number(this.newStage.devicePercentage),
      stageNumber: this.campaign.stages.length + 1,
    });
    this.newStage = this.blankStage();
  }

  removeStage(index: number): void {
    this.campaign.stages.splice(index, 1);
    this.campaign.stages = this.campaign.stages.map((stage, i) => ({
      ...stage,
      stageNumber: i + 1,
    }));
    this.newStage = this.blankStage();
  }

  missingItems(): string[] {
    const missing: string[] = [];
    if (!this.campaign.name.trim()) missing.push('campaign name');
    if (!this.selectedFirmware()) missing.push('firmware');
    if (!this.scheduleAtLocal) missing.push('start time');
    if (!this.campaign.targetRules.length) missing.push('at least one target rule');
    if (!this.campaign.stages.length) missing.push('at least one stage');
    return missing;
  }

  canSubmit(): boolean {
    return !this.submitting && this.missingItems().length === 0;
  }

  submit(): void {
    const firmware = this.selectedFirmware();
    if (!firmware || !this.canSubmit()) return;

    this.submitting = true;
    this.errorMessage = '';

    const request = {
      name: this.campaign.name.trim(),
      description: this.campaign.description,
      firmwareId: firmware.id,
      targetModelIds: [firmware.modelId],
      targetRules: this.campaign.targetRules,
      stages: this.campaign.stages,
      // datetime-local has no zone: it is the user's local time, sent to the API as UTC.
      scheduleAt: new Date(this.scheduleAtLocal).toISOString(),
      triggerOnApproval: this.campaign.triggerOnApproval,
      metadata: {
        enableAutoRetry: this.campaign.enableAutoRetry,
        retryAttempts: this.campaign.retryAttempts,
        retryDelaySeconds: this.campaign.retryDelaySeconds,
        pauseOnErrorRate: this.campaign.pauseOnErrorRate,
        autoRollback: this.campaign.autoRollback,
      },
    };

    this.api.post<typeof request, { id: string }>('campaigns', request).subscribe({
      next: (response) => {
        this.router.navigate(['/ota-updates', response.id]);
      },
      error: (error: HttpErrorResponse) => {
        this.submitting = false;
        const detail = error.error?.message;
        this.errorMessage = `Unable to create campaign${detail ? `: ${detail}` : '.'}`;
        this.cdr.markForCheck();
      },
    });
  }

  cancel(): void {
    this.router.navigate(['/ota-updates']);
  }

  private selectedFirmware(): FirmwareOption | undefined {
    return this.approvedFirmware.find((fw) => fw.id === this.campaign.firmwareId);
  }

  private blankStage(): Stage {
    const next = (this.campaign?.stages.length ?? 0) + 1;
    return {
      stageNumber: next,
      stageName: next === 1 ? 'Pilot' : `Stage ${next}`,
      devicePercentage: next === 1 ? 10 : 100,
      pauseCondition: next === 1 ? 'manual' : 'none',
    };
  }
}
