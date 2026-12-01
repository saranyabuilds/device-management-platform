import { Component, inject, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MaterialModule } from '../../shared/material/material.module';
import { ApiService } from '../../core/http/api.service';
import { HttpClient } from '@angular/common/http';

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
  imports: [CommonModule, FormsModule, MaterialModule],
  selector: 'app-firmware-page',
  template: `
    <section class="page-header">
      <h1>Firmware</h1>
      <p>Catalog, approve, verify, distribute, and rotate signing keys.</p>
    </section>

    <section class="surface-panel">
      <h2>Upload firmware</h2>
      <div class="upload-grid">
        <mat-form-field appearance="outline">
          <mat-label>Model ID</mat-label>
          <input matInput [(ngModel)]="modelId" name="modelId" required />
        </mat-form-field>
        <mat-form-field appearance="outline">
          <mat-label>Semantic version</mat-label>
          <input matInput [(ngModel)]="version" name="version" placeholder="1.2.3" required />
        </mat-form-field>
        <input type="file" (change)="selectFile($event)" />
        <button
          mat-flat-button
          color="primary"
          (click)="upload()"
          [disabled]="!modelId || !version || !selectedFile || uploading"
        >
          Upload
        </button>
      </div>
    </section>

    <section class="surface-panel">
      <div class="section-row">
        <h2>Firmware catalog</h2>
        <button mat-button (click)="loadCatalog()">Refresh</button>
      </div>
      <table *ngIf="firmware.length" class="firmware-table">
        <thead>
          <tr>
            <th>Model</th>
            <th>Version</th>
            <th>Size</th>
            <th>Approved</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          @for (item of firmware; track item.id) {
            <tr>
              <td>{{ item.modelId }}</td>
              <td>{{ item.version }}</td>
              <td>{{ item.fileSizeBytes | number }} bytes</td>
              <td>{{ item.isApproved ? 'Yes' : 'No' }}</td>
              <td>
                <button mat-button (click)="approve(item)" [disabled]="item.isApproved">
                  Approve
                </button>
                <button mat-button (click)="verify(item)">Verify</button>
                <button mat-button (click)="download(item)" [disabled]="!item.isApproved">
                  Download URL
                </button>
              </td>
            </tr>
          }
        </tbody>
      </table>
      <p *ngIf="!firmware.length">No firmware artifacts found.</p>
    </section>

    <section class="surface-panel">
      <div class="section-row">
        <div>
          <h2>Signing key</h2>
          <p *ngIf="keyInfo">Key: {{ keyInfo.publicKeyId }} · {{ keyInfo.algorithm }}</p>
        </div>
        <button mat-stroked-button color="warn" (click)="rotateKey()">Rotate signing key</button>
      </div>
    </section>
  `,
  styles: [
    `
      .surface-panel {
        margin-bottom: 16px;
        padding: 16px;
      }
      .upload-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(180px, 1fr));
        align-items: center;
        gap: 12px;
      }
      .section-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
      }
      .firmware-table {
        width: 100%;
        border-collapse: collapse;
      }
      .firmware-table th,
      .firmware-table td {
        border-bottom: 1px solid rgba(0, 0, 0, 0.08);
        padding: 10px;
        text-align: left;
      }
    `,
  ],
})
export class FirmwarePageComponent implements OnInit {
  private api = inject(ApiService);
  private http = inject(HttpClient);

  firmware: FirmwareItem[] = [];
  keyInfo: { publicKeyId: string; algorithm: string } | null = null;
  modelId = '';
  version = '';
  selectedFile: File | null = null;
  uploading = false;

  ngOnInit(): void {
    this.loadCatalog();
    this.loadKeyInfo();
  }

  loadCatalog(): void {
    this.api.getFirmwareCatalog<FirmwareItem[]>().subscribe((data) => {
      this.firmware = data;
    });
  }

  loadKeyInfo(): void {
    this.api.getSigningKeyInfo<{ publicKeyId: string; algorithm: string }>().subscribe((data) => {
      this.keyInfo = data;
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
        this.loadCatalog();
      },
      error: () => {
        this.uploading = false;
      },
    });
  }

  approve(item: FirmwareItem): void {
    this.api.approveFirmware(item.id).subscribe(() => {
      item.isApproved = true;
    });
  }

  verify(item: FirmwareItem): void {
    this.api.verifyFirmware(item.id).subscribe();
  }

  download(item: FirmwareItem): void {
    this.api.getFirmwareDownloadUrl(item.id).subscribe((response) => {
      window.open(response.url, '_blank');
    });
  }

  rotateKey(): void {
    this.api.rotateSigningKey<{ publicKeyId: string; publicKey: string }>().subscribe((key) => {
      this.keyInfo = { publicKeyId: key.publicKeyId, algorithm: 'RSA-2048' };
    });
  }
}
