import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { BehaviorSubject, of } from 'rxjs';
import { ApiService } from '../../core/http/api.service';
import { NotificationService } from '../../core/notifications/notification.service';
import { DevicesPageComponent } from './devices-page.component';

const device = (serialNumber: string, status: string) => ({
  id: serialNumber,
  serialNumber,
  deviceModel: 'HUB',
  firmwareVersion: '1.0.0',
  customerId: 'acme',
  status,
  onboardingStatus: 'ACTIVE',
  certificate: null,
  lastSeenAt: null,
  connectivityStatus: 'ONLINE',
  createdAt: '2026-12-01T10:00:00',
  updatedAt: '2026-12-01T10:00:00',
});

describe('DevicesPageComponent', () => {
  const api = {
    get: jest.fn(() =>
      of({
        items: [device('SN-1', 'ACTIVE'), device('SN-2', 'MAINTENANCE')],
        page: 0,
        size: 20,
        totalItems: 2,
        totalPages: 1,
      }),
    ),
    download: jest.fn(),
  };
  const queryParams = new BehaviorSubject(convertToParamMap({}));
  let fixture: ComponentFixture<DevicesPageComponent>;

  beforeEach(async () => {
    api.get.mockClear();
    queryParams.next(convertToParamMap({}));

    await TestBed.configureTestingModule({
      imports: [DevicesPageComponent],
      providers: [
        provideNoopAnimations(),
        provideRouter([]),
        { provide: ApiService, useValue: api },
        { provide: NotificationService, useValue: { showError: jest.fn() } },
        { provide: ActivatedRoute, useValue: { queryParamMap: queryParams } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(DevicesPageComponent);
    fixture.detectChanges();
  });

  it('should show status as a dropdown, not a text box', () => {
    expect(fixture.nativeElement.querySelector('mat-select[name="status"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('input[name="status"]')).toBeNull();
  });

  it('should offer known statuses plus any others seen in results', () => {
    expect(fixture.componentInstance.statusOptions('')).toEqual([
      'ACTIVE',
      'ONLINE',
      'OFFLINE',
      'MAINTENANCE',
    ]);
    expect(fixture.componentInstance.statusLabel('MAINTENANCE')).toBe('Maintenance');
  });

  it('should filter as soon as a status is picked', () => {
    api.get.mockClear();

    fixture.componentInstance.selectStatus('OFFLINE');

    expect(api.get).toHaveBeenCalledWith('/devices', { status: 'OFFLINE', page: 0, size: 20 });
  });

  it('should search by the serial number in the address', () => {
    api.get.mockClear();

    queryParams.next(convertToParamMap({ serialNumber: 'SN-9' }));

    expect(api.get).toHaveBeenCalledWith('/devices', { serialNumber: 'SN-9', page: 0, size: 20 });
  });
});
