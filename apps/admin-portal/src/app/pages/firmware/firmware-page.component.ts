import { ChangeDetectorRef, Component, inject, OnInit } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatTooltipModule } from '@angular/material/tooltip';
import { filter } from 'rxjs';
import { MaterialModule } from '../../shared/material/material.module';
import { AuthService } from '../../core/auth/auth.service';
import { ApiService } from '../../core/http/api.service';
import { NotificationService } from '../../core/notifications/notification.service';
import { ConfirmService } from '../../shared/ui/confirm-dialog.component';
import { PageHeaderComponent, StatePanelComponent, StatusBadgeComponent } from '../../shared/ui';

interface FirmwareItem {
  id: string;
  modelId: string;
  version: string;
  fileSizeBytes: number;
  sha256Checksum: string;
  publicKeyId: string;
  isApproved: boolean;
  createdAt: string;
}

@Component({
  imports: [
    DatePipe,
    FormsModule,
    MaterialModule,
    MatTooltipModule,
    PageHeaderComponent,
    StatePanelComponent,
    StatusBadgeComponent,
  ],
  selector: 'app-firmware-page',
  template: `
    <app-page-header
      title="Firmware"
      subtitle="Catalog, approve, verify and distribute firmware, and manage the signing key."
      [breadcrumbs]="[{ label: 'Software' }, { label: 'Firmware' }]"
    >
      <button mat-stroked-button type="button" (click)="loadCatalog()" [disabled]="loading">
        <mat-icon>refresh</mat-icon>
        <span>Refresh</span>
      </button>
    </app-page-header>

    <div class="firmware-layout">
      <section class="surface-panel surface-panel--flush catalog-panel">
        <header class="panel-header">
          <div>
            <h2>Firmware catalog</h2>
            <p>{{ firmware.length }} artifact{{ firmware.length === 1 ? '' : 's' }}</p>
          </div>
        </header>
        @if (loading && !firmware.length) {
          <app-state-panel kind="loading" title="Loading firmware" />
        } @else if (firmware.length) {
          <div class="table-scroll">
            <table class="data-table firmware-table">
              <thead>
                <tr>
                  <th scope="col">Model</th>
                  <th scope="col">Version</th>
                  <th scope="col" class="cell-right">Size</th>
                  <th scope="col">Checksum</th>
                  <th scope="col">Uploaded</th>
                  <th scope="col">Approval</th>
                  <th scope="col" class="cell-actions"><span class="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                @for (item of firmware; track item.id) {
                  <tr>
                    <td>{{ item.modelId }}</td>
                    <td class="mono">v{{ item.version }}</td>
                    <td class="cell-right num" [matTooltip]="item.fileSizeBytes + ' bytes'">
                      {{ formatBytes(item.fileSizeBytes) }}
                    </td>
                    <td class="mono muted" [matTooltip]="item.sha256Checksum">
                      {{ item.sha256Checksum ? item.sha256Checksum.slice(0, 12) + '…' : '–' }}
                    </td>
                    <td>{{ item.createdAt ? (item.createdAt | date: 'mediumDate') : '–' }}</td>
                    <td>
                      <app-status-badge
                        [status]="item.isApproved ? 'APPROVED' : 'PENDING_APPROVAL'"
                        [label]="item.isApproved ? 'Approved' : 'Pending approval'"
                      />
                    </td>
                    <td class="cell-actions">
                      @if (!item.isApproved && canApprove) {
                        <button mat-flat-button type="button" (click)="approve(item)">
                          Approve
                        </button>
                      }
                      <button mat-button type="button" (click)="verify(item)">Verify</button>
                      <button
                        mat-icon-button
                        type="button"
                        (click)="download(item)"
                        [disabled]="!item.isApproved"
                        [matTooltip]="item.isApproved ? 'Open download URL' : 'Approve to download'"
                        aria-label="Open download URL"
                      >
                        <mat-icon>download</mat-icon>
                      </button>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        } @else {
          <app-state-panel
            icon="memory"
            title="No firmware artifacts found."
            message="Upload a signed firmware image to add it to the catalog."
          />
        }
      </section>

      <aside class="side-column">
        @if (canUpload) {
          <section class="surface-panel">
            <header class="panel-header">
              <div>
                <h2>Upload firmware</h2>
                <p>New uploads must be approved before they can be distributed.</p>
              </div>
            </header>
            <form class="upload-form" (ngSubmit)="upload()">
              <mat-form-field appearance="outline" subscriptSizing="dynamic">
                <mat-label>Model ID</mat-label>
                <input matInput [(ngModel)]="modelId" name="modelId" required />
              </mat-form-field>
              <mat-form-field appearance="outline" subscriptSizing="dynamic">
                <mat-label>Semantic version</mat-label>
                <input matInput [(ngModel)]="version" name="version" placeholder="1.2.3" required />
              </mat-form-field>
              <label class="file-drop" [class.file-drop--chosen]="selectedFile">
                <mat-icon aria-hidden="true">{{
                  selectedFile ? 'description' : 'upload_file'
                }}</mat-icon>
                <span>
                  @if (selectedFile) {
                    <strong>{{ selectedFile.name }}</strong>
                    <small>{{ formatBytes(selectedFile.size) }} · click to change</small>
                  } @else {
                    <strong>Choose firmware image</strong>
                    <small>Binary file, signed by the build pipeline</small>
                  }
                </span>
                <input type="file" class="sr-only" (change)="selectFile($event)" />
              </label>
              <button
                mat-flat-button
                type="submit"
                [disabled]="!modelId || !version || !selectedFile || uploading"
              >
                <mat-icon>cloud_upload</mat-icon>
                <span>{{ uploading ? 'Uploading…' : 'Upload' }}</span>
              </button>
            </form>
          </section>
        }

        <section class="surface-panel">
          <header class="panel-header">
            <div>
              <h2>Signing key</h2>
              <p>Devices verify firmware with this key.</p>
            </div>
          </header>
          @if (keyInfo) {
            <dl class="key-info">
              <dt>Key ID</dt>
              <dd class="mono">{{ keyInfo.publicKeyId }}</dd>
              <dt>Algorithm</dt>
              <dd>{{ keyInfo.algorithm }}</dd>
            </dl>
          } @else {
            <p class="muted">Key details are not available.</p>
          }
          @if (canRotateKey) {
            <button mat-stroked-button type="button" class="rotate-button" (click)="rotateKey()">
              <mat-icon>autorenew</mat-icon>
              <span>Rotate signing key</span>
            </button>
          }
        </section>
      </aside>
    </div>
  `,
  styles: [
    `
      .firmware-layout {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 340px;
        gap: 16px;
        align-items: start;
      }
      .side-column {
        display: grid;
        gap: 16px;
      }
      .side-column .surface-panel + .surface-panel {
        margin-top: 0;
      }
      .upload-form {
        display: grid;
        gap: 12px;
      }
      .file-drop {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 14px;
        border: 1px dashed var(--app-border-strong);
        border-radius: var(--app-radius);
        background: var(--app-surface-muted);
        cursor: pointer;
      }
      .file-drop:hover,
      .file-drop:focus-within {
        border-color: var(--app-primary);
        background: var(--app-primary-soft);
      }
      .file-drop--chosen {
        border-style: solid;
      }
      .file-drop mat-icon {
        color: var(--app-primary);
      }
      .file-drop span {
        display: grid;
        min-width: 0;
      }
      .file-drop strong {
        overflow: hidden;
        font-weight: 600;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .file-drop small {
        color: var(--app-text-muted);
      }
      .key-info {
        display: grid;
        grid-template-columns: auto 1fr;
        gap: 6px 16px;
        margin: 0 0 16px;
      }
      .key-info dt {
        color: var(--app-text-muted);
        font-size: 0.8125rem;
      }
      .key-info dd {
        margin: 0;
        overflow-wrap: anywhere;
      }
      .rotate-button {
        --mdc-outlined-button-label-text-color: var(--app-danger-fg);
        --mat-button-outlined-label-text-color: var(--app-danger-fg);
        --mat-button-outlined-outline-color: var(--app-danger-dot);
        --mat-button-outlined-state-layer-color: var(--app-danger-fg);
      }
      @media (max-width: 1100px) {
        .firmware-layout {
          grid-template-columns: 1fr;
        }
      }
    `,
  ],
})
export class FirmwarePageComponent implements OnInit {
  private api = inject(ApiService);
  private auth = inject(AuthService);
  private confirm = inject(ConfirmService);
  private notifications = inject(NotificationService);
  // The portal runs without Zone.js: after async updates, tell Angular to re-render.
  private cdr = inject(ChangeDetectorRef);

  readonly canUpload = this.auth.hasPermission('FIRMWARE_WRITE');
  readonly canApprove = this.auth.hasPermission('RELEASE_APPROVE');
  readonly canRotateKey = this.auth.hasPermission('SIGNING_KEY_MANAGE');

  firmware: FirmwareItem[] = [];
  keyInfo: { publicKeyId: string; algorithm: string } | null = null;
  modelId = '';
  version = '';
  selectedFile: File | null = null;
  uploading = false;
  loading = false;

  ngOnInit(): void {
    this.loadCatalog();
    this.loadKeyInfo();
  }

  loadCatalog(): void {
    this.loading = true;
    this.api.getFirmwareCatalog<FirmwareItem[]>().subscribe({
      next: (data) => {
        this.firmware = data;
        this.loading = false;
        this.cdr.markForCheck();
      },
      error: () => {
        this.loading = false;
        this.cdr.markForCheck();
      },
    });
  }

  loadKeyInfo(): void {
    this.api.getSigningKeyInfo<{ publicKeyId: string; algorithm: string }>().subscribe((data) => {
      this.keyInfo = data;
      this.cdr.markForCheck();
    });
  }

  selectFile(event: Event): void {
    const input = event.target as HTMLInputElement;
    if (input.files) {
      this.selectedFile = input.files[0];
    }
  }

  upload(): void {
    if (!this.modelId || !this.version || !this.selectedFile) return;

    this.uploading = true;
    const formData = new FormData();
    formData.append('modelId', this.modelId);
    formData.append('version', this.version);
    formData.append('file', this.selectedFile);

    this.api.uploadFirmware(formData).subscribe({
      next: () => {
        this.uploading = false;
        this.notifications.showInfo(`Uploaded ${this.modelId} v${this.version}.`);
        this.loadCatalog();
      },
      error: () => {
        this.uploading = false;
        this.cdr.markForCheck();
      },
    });
  }

  approve(item: FirmwareItem): void {
    this.api.approveFirmware(item.id).subscribe(() => {
      item.isApproved = true;
      this.cdr.markForCheck();
    });
  }

  verify(item: FirmwareItem): void {
    this.api.verifyFirmware<{ isValid?: boolean }>(item.id).subscribe((result) => {
      const name = `${item.modelId} v${item.version}`;
      if (result?.isValid === false) {
        this.notifications.showError(`Signature check failed for ${name}.`);
      } else if (result?.isValid === true) {
        this.notifications.showInfo(`Signature verified for ${name}.`);
      }
    });
  }

  download(item: FirmwareItem): void {
    this.api.getFirmwareDownloadUrl(item.id).subscribe((response) => {
      window.open(response.url, '_blank');
    });
  }

  rotateKey(): void {
    this.confirm
      .confirm({
        title: 'Rotate signing key?',
        message:
          'A new key pair is generated and signs all firmware from now on. The current key is ' +
          'retired: devices must fetch the new public key before they can verify new uploads.',
        confirmLabel: 'Rotate key',
        destructive: true,
      })
      .pipe(filter(Boolean))
      .subscribe(() =>
        this.api.rotateSigningKey<{ publicKeyId: string; publicKey: string }>().subscribe((key) => {
          this.keyInfo = { publicKeyId: key.publicKeyId, algorithm: 'RSA-2048' };
          this.notifications.showInfo('Signing key rotated.');
          this.cdr.markForCheck();
        }),
      );
  }

  formatBytes(bytes: number | null | undefined): string {
    if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return '–';
    if (bytes < 1024) return `${bytes} B`;
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
  }
}
