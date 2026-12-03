import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NoopAnimationsModule } from '@angular/platform-browser/animations';
import { of, Subject, throwError } from 'rxjs';
import { AdminUser, AuthService } from '../../core/auth/auth.service';
import { LoginPageComponent } from './login-page.component';

describe('LoginPageComponent', () => {
  const authService = { login: jest.fn() };
  let fixture: ComponentFixture<LoginPageComponent>;
  let component: LoginPageComponent;

  const element = (testId: string): HTMLElement | null =>
    fixture.nativeElement.querySelector(`[data-testid="${testId}"]`);

  beforeEach(async () => {
    authService.login.mockReset();

    await TestBed.configureTestingModule({
      imports: [LoginPageComponent, NoopAnimationsModule],
      providers: [{ provide: AuthService, useValue: authService }],
    }).compileComponents();

    fixture = TestBed.createComponent(LoginPageComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should render email and password fields instead of a simulated login', () => {
    expect(element('login-email')).toBeTruthy();
    expect(element('login-password')).toBeTruthy();
    expect(fixture.nativeElement.textContent).not.toContain('Simulated');
  });

  it('should not call the API when the form is invalid', () => {
    component.form.setValue({ email: 'not-an-email', password: '' });

    component.submit();

    expect(authService.login).not.toHaveBeenCalled();
  });

  it('should sign in with the entered credentials', () => {
    authService.login.mockReturnValue(of({} as AdminUser));
    component.form.setValue({ email: 'operator@example.com', password: 'Secret123!' });

    component.submit();

    expect(authService.login).toHaveBeenCalledWith('operator@example.com', 'Secret123!');
    expect(component.errorMessage()).toBeNull();
  });

  it('should disable submission while signing in', () => {
    const pending = new Subject<AdminUser>();
    authService.login.mockReturnValue(pending);
    component.form.setValue({ email: 'admin@example.com', password: 'Secret123!' });

    component.submit();
    fixture.detectChanges();

    expect(component.submitting()).toBe(true);
    expect((element('login-submit') as HTMLButtonElement).disabled).toBe(true);

    pending.complete();
    expect(component.submitting()).toBe(false);
  });

  it('should show an error for invalid credentials', () => {
    authService.login.mockReturnValue(
      throwError(() => new HttpErrorResponse({ status: 401, statusText: 'Unauthorized' })),
    );
    component.form.setValue({ email: 'admin@example.com', password: 'wrong' });

    component.submit();
    fixture.detectChanges();

    expect(element('login-error')?.textContent).toContain('Invalid email or password.');
    expect(component.submitting()).toBe(false);
  });

  it('should explain when the server is unreachable', () => {
    authService.login.mockReturnValue(
      throwError(() => new HttpErrorResponse({ status: 0, statusText: 'Unknown Error' })),
    );
    component.form.setValue({ email: 'admin@example.com', password: 'Secret123!' });

    component.submit();

    expect(component.errorMessage()).toContain('Unable to reach the server');
  });

  it('should prefill the email from a demo account without a password', () => {
    component.useDemoAccount({ label: 'Viewer', email: 'viewer@example.com' });

    expect(component.form.getRawValue()).toEqual({ email: 'viewer@example.com', password: '' });
  });
});
