import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { AuthService } from '../../core/auth/auth.service';
import { ApiService } from '../../core/http/api.service';
import { NotificationService } from '../../core/notifications/notification.service';
import { ConfirmService } from '../../shared/ui/confirm-dialog.component';
import { FirmwarePageComponent } from './firmware-page.component';

const catalog = () => [
  {
    id: 'fw-1',
    modelId: 'SENSOR-HUB-X1',
    version: '1.0.0',
    fileSizeBytes: 2048,
    sha256Checksum: 'aa'.repeat(32),
    publicKeyId: 'key-1',
    isApproved: true,
    createdAt: '2026-01-01T00:00:00Z',
  },
  {
    id: 'fw-2',
    modelId: 'SENSOR-HUB-X1',
    version: '1.1.0',
    fileSizeBytes: 3 * 1024 * 1024,
    sha256Checksum: 'bb'.repeat(32),
    publicKeyId: 'key-1',
    isApproved: false,
    createdAt: '2026-01-02T00:00:00Z',
  },
];

describe('FirmwarePageComponent', () => {
  let permissions: string[];
  let fixture: ComponentFixture<FirmwarePageComponent>;
  const api = {
    getFirmwareCatalog: jest.fn(() => of(catalog())),
    getSigningKeyInfo: jest.fn(() => of({ publicKeyId: 'key-1', algorithm: 'RSA-2048' })),
    uploadFirmware: jest.fn((_form: FormData) => of({})),
    approveFirmware: jest.fn((_id: string) => of({})),
    verifyFirmware: jest.fn((_id: string) => of({ isValid: true })),
    getFirmwareDownloadUrl: jest.fn((_id: string) => of({ url: 'https://s3.example/fw-1' })),
    rotateSigningKey: jest.fn(() => of({ publicKeyId: 'key-2', publicKey: 'PEM' })),
  };
  const notifications = { showInfo: jest.fn(), showError: jest.fn() };
  const confirm = { confirm: jest.fn(() => of(true)) };

  const text = () => (fixture.nativeElement.textContent as string).replace(/\s+/g, ' ');
  const buttons = (label: string) =>
    Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    ).filter((button) => button.textContent?.includes(label));

  async function render(granted: string[]): Promise<void> {
    permissions = granted;
    await TestBed.configureTestingModule({
      imports: [FirmwarePageComponent],
      providers: [
        provideNoopAnimations(),
        provideRouter([]),
        { provide: ApiService, useValue: api },
        { provide: NotificationService, useValue: notifications },
        { provide: ConfirmService, useValue: confirm },
        {
          provide: AuthService,
          useValue: { hasPermission: (p: string) => permissions.includes(p) },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(FirmwarePageComponent);
    fixture.detectChanges();
  }

  beforeEach(() => {
    jest.clearAllMocks();
    confirm.confirm.mockReturnValue(of(true));
  });

  afterEach(() => fixture.destroy());

  describe('for a release manager', () => {
    beforeEach(() =>
      render(['FIRMWARE_READ', 'FIRMWARE_WRITE', 'RELEASE_APPROVE', 'SIGNING_KEY_MANAGE']),
    );

    it('lists the catalog with sizes and the signing key', () => {
      expect(text()).toContain('v1.0.0');
      expect(text()).toContain('v1.1.0');
      expect(text()).toContain('2.0 KB');
      expect(text()).toContain('3.0 MB');
      expect(text()).toContain('key-1');
    });

    it('offers approval only for the build not yet approved, and marks it approved', () => {
      const approve = buttons('Approve');
      expect(approve.length).toBe(1);

      approve[0].click();

      expect(api.approveFirmware).toHaveBeenCalledWith('fw-2');
      expect(fixture.componentInstance.firmware[1].isApproved).toBe(true);
    });

    it('uploads the model, version and file, then reloads the catalog', () => {
      const page = fixture.componentInstance;
      page.modelId = 'SENSOR-HUB-X1';
      page.version = '1.2.0';
      expect(api.uploadFirmware).not.toHaveBeenCalled();
      page.upload();
      expect(api.uploadFirmware).not.toHaveBeenCalled();

      page.selectedFile = new File([new Uint8Array(10)], 'fw.bin');
      api.getFirmwareCatalog.mockClear();
      page.upload();

      const form = api.uploadFirmware.mock.calls[0][0];
      expect(form.get('modelId')).toBe('SENSOR-HUB-X1');
      expect(form.get('version')).toBe('1.2.0');
      expect((form.get('file') as File).name).toBe('fw.bin');
      expect(notifications.showInfo).toHaveBeenCalledWith('Uploaded SENSOR-HUB-X1 v1.2.0.');
      expect(api.getFirmwareCatalog).toHaveBeenCalled();
      expect(page.uploading).toBe(false);
    });

    it('reports whether the stored signature checks out', () => {
      const [first, second] = buttons('Verify');
      first.click();
      expect(notifications.showInfo).toHaveBeenCalledWith(
        'Signature verified for SENSOR-HUB-X1 v1.0.0.',
      );

      api.verifyFirmware.mockReturnValueOnce(of({ isValid: false }));
      second.click();
      expect(notifications.showError).toHaveBeenCalledWith(
        'Signature check failed for SENSOR-HUB-X1 v1.1.0.',
      );
    });

    it('rotates the signing key only after confirmation', () => {
      confirm.confirm.mockReturnValueOnce(of(false));
      fixture.componentInstance.rotateKey();
      expect(api.rotateSigningKey).not.toHaveBeenCalled();

      fixture.componentInstance.rotateKey();
      fixture.detectChanges();
      expect(api.rotateSigningKey).toHaveBeenCalledTimes(1);
      expect(text()).toContain('key-2');
    });
  });

  describe('for a viewer', () => {
    beforeEach(() => render(['FIRMWARE_READ']));

    it('shows the catalog without upload, approval or key rotation', () => {
      expect(text()).toContain('v1.1.0');
      expect(fixture.nativeElement.querySelector('input[name="modelId"]')).toBeNull();
      expect(buttons('Approve').length).toBe(0);
      expect(buttons('Rotate').length).toBe(0);
      expect(buttons('Verify').length).toBe(2);
    });
  });

  it('formats sizes', async () => {
    await render([]);
    const page = fixture.componentInstance;
    expect(page.formatBytes(undefined)).toBe('–');
    expect(page.formatBytes(512)).toBe('512 B');
    expect(page.formatBytes(150 * 1024)).toBe('150 KB');
    expect(page.formatBytes(5 * 1024 ** 3)).toBe('5.0 GB');
  });
});
