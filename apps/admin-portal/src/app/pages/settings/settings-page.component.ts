import { AsyncPipe } from '@angular/common';
import { Component, inject } from '@angular/core';
import { environment } from '../../../environments/environment';
import { AuthService } from '../../core/auth/auth.service';
import { PageHeaderComponent, StatePanelComponent, humanizeStatus } from '../../shared/ui';

@Component({
  imports: [AsyncPipe, PageHeaderComponent, StatePanelComponent],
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
  readonly user$ = inject(AuthService).currentUser$;
  readonly environmentName = environment.environmentName;
  readonly production = environment.production;
  readonly apiBaseUrl = environment.apiBaseUrl;

  label(value: string): string {
    return humanizeStatus(value);
  }
}
