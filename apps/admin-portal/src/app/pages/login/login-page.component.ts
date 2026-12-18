import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, OnInit, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { finalize } from 'rxjs';
import { AuthService } from '../../core/auth/auth.service';
import { MaterialModule } from '../../shared/material/material.module';
import { environment } from '../../../environments/environment';

interface DemoAccount {
  readonly label: string;
  readonly email: string;
}

@Component({
  imports: [MaterialModule, ReactiveFormsModule],
  selector: 'app-login-page',
  styleUrl: './login-page.component.scss',
  templateUrl: './login-page.component.html',
})
export class LoginPageComponent implements OnInit {
  private readonly authService = inject(AuthService);

  readonly form = inject(FormBuilder).nonNullable.group({
    email: ['', [Validators.required, Validators.email]],
    password: ['', Validators.required],
  });

  readonly submitting = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly hidePassword = signal(true);
  /** The identity provider's name when single sign-on is offered. */
  readonly ssoProvider = signal<string | null>(null);

  ngOnInit(): void {
    // Back from the identity provider: device-api put the outcome in the URL fragment, which
    // never reaches a server. Remove it from the address bar and history straight away.
    const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const handOff = fragment.get('sso');
    const refused = fragment.get('sso_error');
    if (handOff || refused) {
      history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    if (refused) {
      this.errorMessage.set(singleSignOnErrorMessage(refused));
    } else if (handOff) {
      this.submitting.set(true);
      this.authService
        .completeSingleSignOn(handOff)
        .pipe(finalize(() => this.submitting.set(false)))
        .subscribe({
          error: () => this.errorMessage.set('Single sign-on expired. Please try again.'),
        });
    }
    this.authService.singleSignOn().subscribe((settings) => {
      this.ssoProvider.set(settings.enabled ? (settings.name ?? 'single sign-on') : null);
    });
  }

  signInWithProvider(): void {
    this.submitting.set(true);
    this.authService.startSingleSignOn();
  }

  /** Seeded device-api users; listed only in non-production builds to help demos. */
  readonly demoAccounts: readonly DemoAccount[] = environment.production
    ? []
    : [
        { label: 'Admin', email: 'admin@example.com' },
        { label: 'Operator', email: 'operator@example.com' },
        { label: 'Viewer', email: 'viewer@example.com' },
      ];

  submit(): void {
    if (this.form.invalid || this.submitting()) {
      this.form.markAllAsTouched();
      return;
    }

    const { email, password } = this.form.getRawValue();
    this.submitting.set(true);
    this.errorMessage.set(null);

    this.authService
      .login(email, password)
      .pipe(finalize(() => this.submitting.set(false)))
      .subscribe({
        error: (error: unknown) => this.errorMessage.set(loginErrorMessage(error)),
      });
  }

  useDemoAccount(account: DemoAccount): void {
    this.form.patchValue({ email: account.email, password: '' });
    this.errorMessage.set(null);
  }

  togglePasswordVisibility(): void {
    this.hidePassword.update((hidden) => !hidden);
  }
}

const singleSignOnErrorMessage = (reason: string): string => {
  switch (reason) {
    case 'cancelled':
      return 'Single sign-on was cancelled.';
    case 'no-access':
      return 'Your account has no access to this platform. Ask an administrator to add you.';
    case 'inactive':
      return 'Your account is deactivated. Ask an administrator.';
    case 'unverified':
      return 'Your identity provider has not verified your email address.';
    case 'expired':
      return 'Single sign-on took too long or started in another browser. Please try again.';
    default:
      return 'Single sign-on failed. Please try again.';
  }
};

const loginErrorMessage = (error: unknown): string => {
  if (error instanceof HttpErrorResponse) {
    switch (error.status) {
      case 0:
        return 'Unable to reach the server. Check that device-api is running.';
      case 400:
      case 401:
        return 'Invalid email or password.';
      case 423:
      case 429:
        return 'Too many attempts. Please wait and try again.';
    }
  }
  return 'Sign-in failed. Please try again.';
};
