import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, signal } from '@angular/core';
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
export class LoginPageComponent {
  private readonly authService = inject(AuthService);

  readonly form = inject(FormBuilder).nonNullable.group({
    email: ['', [Validators.required, Validators.email]],
    password: ['', Validators.required],
  });

  readonly submitting = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly hidePassword = signal(true);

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
