import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { AuthService } from '../../core/auth/auth.service';
import { ApiService } from '../../core/http/api.service';
import { NotificationService } from '../../core/notifications/notification.service';
import { AlertsPageComponent, DeviceAlert } from './alerts-page.component';

const openAlert: DeviceAlert = {
  id: 'a-1',
  deviceId: 'SN-1',
  rule: 'BATTERY_CRITICAL',
  severity: 'CRITICAL',
  reason: 'Battery below 20%',
  value: 12,
  status: 'OPEN',
  openedAt: '2026-12-15T10:00:00.000Z',
  acknowledgedAt: null,
  acknowledgedBy: null,
  resolvedAt: null,
  resolvedBy: null,
  note: null,
};

describe('AlertsPageComponent', () => {
  const api = { get: jest.fn(), post: jest.fn() };
  const notifications = { showInfo: jest.fn(), showError: jest.fn() };
  let permissions: string[];
  let fixture: ComponentFixture<AlertsPageComponent>;

  const byTestId = (id: string): HTMLButtonElement | null =>
    fixture.nativeElement.querySelector(`[data-testid="${id}"]`);

  async function render(): Promise<void> {
    await TestBed.configureTestingModule({
      imports: [AlertsPageComponent],
      providers: [
        provideNoopAnimations(),
        provideRouter([]),
        { provide: ApiService, useValue: api },
        { provide: NotificationService, useValue: notifications },
        {
          provide: AuthService,
          useValue: { hasPermission: (permission: string) => permissions.includes(permission) },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(AlertsPageComponent);
    fixture.detectChanges();
  }

  beforeEach(() => {
    jest.clearAllMocks();
    api.get.mockReturnValue(of([openAlert]));
  });

  it('lists active alerts first', async () => {
    permissions = ['TELEMETRY_READ'];
    await render();

    expect(api.get).toHaveBeenCalledWith('telemetry/alerts', { status: 'active', limit: 200 });
    expect(fixture.nativeElement.textContent).toContain('Battery below 20%');
    expect(fixture.nativeElement.textContent).toContain('reading 12');
  });

  it('offers no actions to someone who may only read', async () => {
    permissions = ['TELEMETRY_READ'];
    await render();

    expect(byTestId('acknowledge-a-1')).toBeNull();
    expect(byTestId('resolve-a-1')).toBeNull();
  });

  it('acknowledges an alert and keeps it in the active list', async () => {
    permissions = ['TELEMETRY_READ', 'DEVICE_WRITE'];
    await render();
    api.post.mockReturnValue(
      of({ ...openAlert, status: 'ACKNOWLEDGED', acknowledgedBy: 'ops@example.com' }),
    );

    byTestId('acknowledge-a-1')?.click();
    fixture.detectChanges();

    expect(api.post).toHaveBeenCalledWith('telemetry/alerts/a-1/acknowledge', {});
    expect(fixture.nativeElement.textContent).toContain('acknowledged by ops@example.com');
    expect(byTestId('acknowledge-a-1')).toBeNull();
    expect(byTestId('resolve-a-1')).not.toBeNull();
  });

  it('removes a resolved alert from the active list', async () => {
    permissions = ['TELEMETRY_READ', 'DEVICE_WRITE'];
    await render();
    api.post.mockReturnValue(
      of({ ...openAlert, status: 'RESOLVED', resolvedBy: 'ops@example.com' }),
    );

    byTestId('resolve-a-1')?.click();
    fixture.detectChanges();

    expect(byTestId('alert-a-1')).toBeNull();
    expect(notifications.showInfo).toHaveBeenCalledWith('Alert resolved.');
  });

  it('filters by device, in upper case like serial numbers', async () => {
    permissions = ['TELEMETRY_READ'];
    await render();

    fixture.componentInstance.deviceId.set(' sn-7 ');
    fixture.componentInstance.load();

    expect(api.get).toHaveBeenLastCalledWith('telemetry/alerts', {
      status: 'active',
      deviceId: 'SN-7',
      limit: 200,
    });
  });

  it('says so when alerts cannot be loaded', async () => {
    permissions = ['TELEMETRY_READ'];
    api.get.mockReturnValue(throwError(() => new Error('down')));
    await render();

    expect(fixture.nativeElement.textContent).toContain('Alerts could not be loaded.');
  });
});
