import { AsyncPipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, signal } from '@angular/core';
import { FormsModule, NgForm } from '@angular/forms';
import { environment } from '../../../environments/environment';
import { AuthService } from '../../core/auth/auth.service';
import { NotificationService } from '../../core/notifications/notification.service';
import { MaterialModule } from '../../shared/material/material.module';
import { PageHeaderComponent, StatePanelComponent, humanizeStatus } from '../../shared/ui';

@Component({
  imports: [AsyncPipe, FormsModule, MaterialModule, PageHeaderComponent, StatePanelComponent],
  selector: 'app-settings-page',
  template: `
    <app-page-header
      title="Settings"
      subtitle="Your account and this portal's environment."
      [breadcrumbs]="[{ label: 'Administration' }, { label: 'Settings' }]"
    />

    <div class="settings-grid">
      @if (user$ | async; as user) {
        <section class="surface-panel">
          <header class="panel-header">
            <div>
              <h2>Account</h2>
              <p>Signed-in user and what they may do.</p>
            </div>
          </header>
          <dl class="settings-list">
            <dt>Name</dt>
            <dd>{{ user.displayName }}</dd>
            <dt>Email</dt>
            <dd>{{ user.email }}</dd>
            <dt>Roles</dt>
            <dd>
              @for (role of user.roles; track role) {
                <span class="chip">{{ label(role) }}</span>
              } @empty {
                <span class="muted">None</span>
              }
            </dd>
            <dt>Permissions</dt>
            <dd>
              @for (permission of user.permissions; track permission) {
                <span class="chip chip--mono">{{ permission }}</span>
              } @empty {
                <span class="muted">None</span>
              }
            </dd>
          </dl>
        </section>
      }

      <section class="surface-panel">
        <header class="panel-header">
          <div>
            <h2>Change password</h2>
            <p>Signs you out on every other device.</p>
          </div>
        </header>
        <form
          class="password-form"
          #passwordForm="ngForm"
          (ngSubmit)="changePassword(passwordForm)"
        >
          <mat-form-field appearance="outline">
            <mat-label>Current password</mat-label>
            <input
              matInput
              type="password"
              name="currentPassword"
              autocomplete="current-password"
              required
              ngModel
            />
          </mat-form-field>
          <mat-form-field appearance="outline">
            <mat-label>New password</mat-label>
            <input
              matInput
              type="password"
              name="newPassword"
              autocomplete="new-password"
              required
              ngModel
            />
            <mat-hint>12+ characters with upper and lower case, a number and a symbol</mat-hint>
          </mat-form-field>
          <button
            mat-flat-button
            color="primary"
            type="submit"
            data-testid="change-password"
            [disabled]="passwordForm.invalid || saving()"
          >
            Change Password
          </button>
        </form>
      </section>

      <section class="surface-panel">
        <header class="panel-header">
          <div>
            <h2>Environment</h2>
            <p>Where this portal sends its requests.</p>
          </div>
        </header>
        <dl class="settings-list">
          <dt>Environment</dt>
          <dd>{{ environmentName }}</dd>
          <dt>Build</dt>
          <dd>{{ production ? 'Production build' : 'Development build' }}</dd>
          <dt>API base path</dt>
          <dd class="mono">{{ apiBaseUrl }}</dd>
        </dl>
      </section>

      <section class="surface-panel wide">
        <app-state-panel
          kind="info"
          icon="tune"
          title="Tenant and integration settings are not available yet."
          message="Tenant preferences, notification channels and integrations will be managed here."
        />
      </section>
    </div>
  `,
  styles: [
    `
      .settings-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 16px;
        align-items: start;
      }
      .settings-grid .surface-panel + .surface-panel {
        margin-top: 0;
      }
      .password-form {
        display: grid;
        gap: 12px;
        max-width: 420px;
      }
      .wide {
        grid-column: 1 / -1;
      }
      .settings-list {
        display: grid;
        grid-template-columns: 140px 1fr;
        gap: 12px 16px;
        margin: 0;
      }
      .settings-list dt {
        color: var(--app-text-muted);
        font-size: 0.8125rem;
      }
      .settings-list dd {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin: 0;
        overflow-wrap: anywhere;
      }
      .chip {
        padding: 1px 8px;
        border: 1px solid var(--app-border-color);
        border-radius: var(--app-radius-sm);
        background: var(--app-surface-muted);
        font-size: 0.75rem;
      }
      .chip--mono {
        font-family: 'JetBrains Mono', 'SFMono-Regular', Menlo, Consolas, monospace;
      }
      @media (max-width: 900px) {
        .settings-grid {
          grid-template-columns: 1fr;
        }
      }
    `,
  ],
})
export class SettingsPageComponent {
  private readonly auth = inject(AuthService);
  private readonly notifications = inject(NotificationService);
  readonly user$ = this.auth.currentUser$;
  readonly saving = signal(false);
  readonly environmentName = environment.environmentName;
  readonly production = environment.production;
  readonly apiBaseUrl = environment.apiBaseUrl;

  changePassword(form: NgForm): void {
    const { currentPassword, newPassword } = form.value as {
      currentPassword: string;
      newPassword: string;
    };
    this.saving.set(true);
    this.auth.changePassword(currentPassword, newPassword).subscribe({
      next: () => {
        this.saving.set(false);
        form.resetForm();
        this.notifications.showInfo('Password changed. Your other sessions were signed out.');
      },
      error: (error: HttpErrorResponse) => {
        this.saving.set(false);
        const body = error.error as
          | { message?: string; fieldErrors?: { message: string }[] }
          | undefined;
        this.notifications.showError(
          body?.fieldErrors?.map((field) => field.message).join(' ') ||
            body?.message ||
            'Unable to change the password.',
        );
      },
    });
  }

  label(value: string): string {
    return humanizeStatus(value);
  }
}
