import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NoopAnimationsModule } from '@angular/platform-browser/animations';
import { of, throwError } from 'rxjs';
import { ApiService } from '../../core/http/api.service';
import { NotificationService } from '../../core/notifications/notification.service';
import { UsersPageComponent } from './users-page.component';

describe('UsersPageComponent role activation', () => {
  const demoRole = {
    id: 'DEMO_USER',
    name: 'Demo user',
    description: 'Demo access',
    permissions: ['DEVICE_READ', 'AUDIT_READ'],
    active: false,
    systemRole: false,
  };
  const viewerRole = {
    id: 'VIEWER',
    name: 'Viewer',
    description: 'Read-only device access',
    permissions: ['DEVICE_READ'],
    active: true,
    systemRole: true,
  };

  let roles = [demoRole, viewerRole];
  const api = {
    get: jest.fn((path: string) => {
      switch (path) {
        case '/users':
          return of([]);
        case '/roles':
          return of(roles);
        default:
          return of(['DEVICE_READ', 'AUDIT_READ']);
      }
    }),
    put: jest.fn(),
    post: jest.fn(),
  };
  const notifications = { showInfo: jest.fn(), showError: jest.fn() };
  let fixture: ComponentFixture<UsersPageComponent>;

  const toggleButton = (roleId: string): HTMLButtonElement | null =>
    fixture.nativeElement.querySelector(`[data-testid="role-toggle-${roleId}"]`);

  beforeEach(async () => {
    roles = [demoRole, viewerRole];
    api.get.mockClear();
    api.put.mockReset();
    notifications.showInfo.mockReset();
    notifications.showError.mockReset();

    await TestBed.configureTestingModule({
      imports: [UsersPageComponent, NoopAnimationsModule],
      providers: [
        { provide: ApiService, useValue: api },
        { provide: NotificationService, useValue: notifications },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(UsersPageComponent);
    fixture.detectChanges();
  });

  it('should offer Activate for an inactive custom role and nothing for system roles', () => {
    expect(toggleButton('DEMO_USER')?.textContent?.trim()).toBe('Activate');
    expect(toggleButton('VIEWER')).toBeNull();
  });

  it('should activate the role and reload users and roles', () => {
    api.put.mockImplementation(() => {
      roles = [{ ...demoRole, active: true }, viewerRole];
      return of(roles[0]);
    });
    api.get.mockClear();

    toggleButton('DEMO_USER')?.click();
    fixture.detectChanges();

    expect(api.put).toHaveBeenCalledWith('/roles/DEMO_USER', {
      name: 'Demo user',
      description: 'Demo access',
      permissions: ['DEVICE_READ', 'AUDIT_READ'],
      active: true,
    });
    expect(notifications.showInfo).toHaveBeenCalledWith('Role activated.');
    expect(api.get).toHaveBeenCalledWith('/users');
    expect(api.get).toHaveBeenCalledWith('/roles');
    expect(toggleButton('DEMO_USER')?.textContent?.trim()).toBe('Deactivate');
  });

  it('should report a failed activation and re-enable the page', () => {
    api.put.mockReturnValue(throwError(() => new Error('boom')));

    toggleButton('DEMO_USER')?.click();
    fixture.detectChanges();

    expect(notifications.showError).toHaveBeenCalledWith('Unable to activate role.');
    expect(toggleButton('DEMO_USER')?.disabled).toBe(false);
  });
});
