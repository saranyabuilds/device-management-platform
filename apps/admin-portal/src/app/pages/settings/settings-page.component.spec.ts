import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NoopAnimationsModule } from '@angular/platform-browser/animations';
import { NgForm } from '@angular/forms';
import { BehaviorSubject, of, throwError } from 'rxjs';
import { AuthService } from '../../core/auth/auth.service';
import { NotificationService } from '../../core/notifications/notification.service';
import { SettingsPageComponent } from './settings-page.component';

describe('SettingsPageComponent password change', () => {
  const auth = {
    currentUser$: new BehaviorSubject({
      displayName: 'Dana',
      email: 'dana@example.com',
      roles: ['VIEWER'],
      permissions: ['DEVICE_READ'],
    }),
    changePassword: jest.fn(),
  };
  const notifications = { showInfo: jest.fn(), showError: jest.fn() };
  let fixture: ComponentFixture<SettingsPageComponent>;

  const form = (value: Record<string, string>): NgForm =>
    ({ value, resetForm: jest.fn() }) as unknown as NgForm;

  beforeEach(async () => {
    jest.clearAllMocks();
    await TestBed.configureTestingModule({
      imports: [SettingsPageComponent, NoopAnimationsModule],
      providers: [
        { provide: AuthService, useValue: auth },
        { provide: NotificationService, useValue: notifications },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(SettingsPageComponent);
    fixture.detectChanges();
  });

  it('changes the password and clears the form', () => {
    auth.changePassword.mockReturnValue(of(undefined));
    const passwordForm = form({ currentPassword: 'Old-Passw0rd!', newPassword: 'N3w-Passw0rd!' });

    fixture.componentInstance.changePassword(passwordForm);

    expect(auth.changePassword).toHaveBeenCalledWith('Old-Passw0rd!', 'N3w-Passw0rd!');
    expect(passwordForm.resetForm).toHaveBeenCalled();
    expect(notifications.showInfo).toHaveBeenCalledWith(
      'Password changed. Your other sessions were signed out.',
    );
    expect(fixture.componentInstance.saving()).toBe(false);
  });

  it('shows the reason a password change was refused', () => {
    auth.changePassword.mockReturnValue(
      throwError(() => ({ error: { message: 'The current password is wrong' } })),
    );

    fixture.componentInstance.changePassword(form({ currentPassword: 'x', newPassword: 'y' }));

    expect(notifications.showError).toHaveBeenCalledWith('The current password is wrong');
    expect(fixture.componentInstance.saving()).toBe(false);
  });
});
