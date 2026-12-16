import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NoopAnimationsModule } from '@angular/platform-browser/animations';
import { of, throwError } from 'rxjs';
import { AuthService } from '../../core/auth/auth.service';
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
  const auth = { hasPermission: jest.fn(() => true) };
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
        { provide: AuthService, useValue: auth },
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

describe('UsersPageComponent user management', () => {
  const viewerRole = {
    id: 'VIEWER',
    name: 'Viewer',
    description: 'Read-only',
    permissions: ['DEVICE_READ'],
    active: true,
    systemRole: true,
  };
  const dana = {
    id: 'u-1',
    email: 'dana@example.com',
    displayName: 'Dana',
    active: true,
    roles: ['VIEWER'],
    permissions: ['DEVICE_READ'],
  };
  const api = {
    get: jest.fn((path: string) => {
      switch (path) {
        case '/users':
          return of([dana]);
        case '/roles':
          return of([viewerRole]);
        default:
          return of(['DEVICE_READ']);
      }
    }),
    put: jest.fn(),
    post: jest.fn(),
    patch: jest.fn(),
  };
  const notifications = { showInfo: jest.fn(), showError: jest.fn() };
  let permissions: string[];
  let fixture: ComponentFixture<UsersPageComponent>;

  const byTestId = (id: string): HTMLButtonElement | null =>
    fixture.nativeElement.querySelector(`[data-testid="${id}"]`);

  async function render(): Promise<void> {
    await TestBed.configureTestingModule({
      imports: [UsersPageComponent, NoopAnimationsModule],
      providers: [
        { provide: ApiService, useValue: api },
        { provide: NotificationService, useValue: notifications },
        {
          provide: AuthService,
          useValue: { hasPermission: (permission: string) => permissions.includes(permission) },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(UsersPageComponent);
    fixture.detectChanges();
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('lets a user administrator add a user with the chosen roles', async () => {
    permissions = ['USER_READ', 'USER_WRITE'];
    await render();
    const created = { ...dana, id: 'u-2', email: 'eve@example.com', displayName: 'Eve' };
    api.post.mockReturnValue(of(created));

    const component = fixture.componentInstance;
    component.updateUserDraft({
      email: 'eve@example.com',
      displayName: 'Eve',
      password: 'Str0ng-Passw0rd!',
    });
    component.setDraftRole('VIEWER', true);
    component.createUser();
    fixture.detectChanges();

    expect(api.post).toHaveBeenCalledWith('/users', {
      email: 'eve@example.com',
      displayName: 'Eve',
      password: 'Str0ng-Passw0rd!',
      roles: ['VIEWER'],
    });
    expect(notifications.showInfo).toHaveBeenCalledWith('Eve can now sign in.');
    expect(fixture.nativeElement.textContent).toContain('eve@example.com');
  });

  it('shows why the API refused a new user', async () => {
    permissions = ['USER_READ', 'USER_WRITE'];
    await render();
    api.post.mockReturnValue(
      throwError(() => ({
        error: { message: 'Password policy failed', fieldErrors: [{ message: 'Too short' }] },
      })),
    );

    fixture.componentInstance.createUser();

    expect(notifications.showError).toHaveBeenCalledWith('Too short');
  });

  it('deactivates a user', async () => {
    permissions = ['USER_READ', 'USER_WRITE'];
    await render();
    api.patch.mockReturnValue(of({ ...dana, active: false }));

    byTestId('user-toggle-u-1')?.click();
    fixture.detectChanges();

    expect(api.patch).toHaveBeenCalledWith('/users/u-1', { active: false });
    expect(fixture.nativeElement.textContent).toContain('Deactivated');
    expect(byTestId('user-toggle-u-1')?.textContent?.trim()).toBe('Activate');
  });

  it('resets a password', async () => {
    permissions = ['USER_READ', 'USER_WRITE'];
    await render();
    api.post.mockReturnValue(of(undefined));

    fixture.componentInstance.startPasswordReset('u-1');
    fixture.componentInstance.updateResetPassword('N3w-Passw0rd!');
    fixture.componentInstance.resetPassword(dana);

    expect(api.post).toHaveBeenCalledWith('/users/u-1/password', { password: 'N3w-Passw0rd!' });
    expect(notifications.showInfo).toHaveBeenCalledWith(
      'Password changed. Dana was signed out everywhere.',
    );
  });

  it('only lists users for someone who may read them', async () => {
    permissions = ['USER_READ'];
    await render();

    expect(fixture.nativeElement.textContent).toContain('dana@example.com');
    expect(byTestId('create-user')).toBeNull();
    expect(byTestId('user-toggle-u-1')).toBeNull();
    expect(byTestId('reset-u-1')).toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('Save Roles');
  });
});
