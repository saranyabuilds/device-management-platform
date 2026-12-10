import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';

export type StateKind = 'loading' | 'empty' | 'error' | 'info';

const DEFAULT_ICONS: Record<StateKind, string> = {
  loading: '',
  empty: 'inbox',
  error: 'error_outline',
  info: 'info',
};

/** The loading, empty and error message shown in place of a list. Put action buttons inside. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatIconModule, MatProgressSpinnerModule],
  selector: 'app-state-panel',
  host: {
    '[attr.data-kind]': 'kind()',
    '[attr.role]': "kind() === 'error' ? 'alert' : 'status'",
  },
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 8px;
      min-height: 180px;
      padding: 32px 24px;
      color: var(--app-text-muted);
      text-align: center;
    }
    :host([data-compact]) {
      min-height: 96px;
      padding: 16px;
    }
    .icon {
      display: grid;
      width: 44px;
      height: 44px;
      place-items: center;
      border-radius: 50%;
      background: var(--app-neutral-bg);
      color: var(--app-neutral-fg);
    }
    :host([data-kind='error']) .icon {
      background: var(--app-danger-bg);
      color: var(--app-danger-fg);
    }
    :host([data-kind='info']) .icon {
      background: var(--app-info-bg);
      color: var(--app-info-fg);
    }
    strong {
      color: var(--app-text);
      font-size: 0.9375rem;
      font-weight: 600;
    }
    p {
      max-width: 440px;
      margin: 0;
    }
    .actions {
      display: flex;
      gap: 8px;
      margin-top: 4px;
    }
    .actions:empty {
      display: none;
    }
  `,
  template: `
    @if (kind() === 'loading') {
      <mat-spinner diameter="28" />
    } @else {
      <span class="icon" aria-hidden="true"
        ><mat-icon>{{ resolvedIcon() }}</mat-icon></span
      >
    }
    <strong>{{ title() }}</strong>
    @if (message()) {
      <p>{{ message() }}</p>
    }
    <div class="actions"><ng-content /></div>
  `,
})
export class StatePanelComponent {
  readonly kind = input<StateKind>('empty');
  readonly title = input.required<string>();
  readonly message = input<string>('');
  readonly icon = input<string>('');

  protected readonly resolvedIcon = computed(() => this.icon() || DEFAULT_ICONS[this.kind()]);
}
