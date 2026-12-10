import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';
import { StatusTone } from './status-badge.component';

/** One headline number on a dashboard, optionally linking to the list behind it. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatIconModule, RouterLink],
  selector: 'app-kpi-card',
  host: { '[attr.data-tone]': 'tone()' },
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      border: 1px solid var(--app-border-color);
      border-radius: var(--app-radius);
      background: var(--app-surface);
      box-shadow: var(--app-shadow-sm);
      --accent-bg: var(--app-primary-soft);
      --accent-fg: var(--app-primary);
    }
    :host([data-tone='success']) {
      --accent-bg: var(--app-success-bg);
      --accent-fg: var(--app-success-fg);
    }
    :host([data-tone='warning']) {
      --accent-bg: var(--app-warning-bg);
      --accent-fg: var(--app-warning-fg);
    }
    :host([data-tone='danger']) {
      --accent-bg: var(--app-danger-bg);
      --accent-fg: var(--app-danger-fg);
    }
    .body {
      flex: 1 1 auto;
      display: grid;
      align-content: start;
      grid-template-columns: 1fr auto;
      gap: 4px 12px;
      padding: 16px 18px;
    }
    .label {
      color: var(--app-text-muted);
      font-size: 0.8125rem;
      font-weight: 500;
    }
    .icon {
      display: grid;
      grid-row: span 2;
      width: 36px;
      height: 36px;
      place-items: center;
      border-radius: var(--app-radius);
      background: var(--accent-bg);
      color: var(--accent-fg);
    }
    .icon mat-icon {
      width: 20px;
      height: 20px;
      font-size: 20px;
    }
    .value {
      font-size: 1.75rem;
      font-weight: 650;
      letter-spacing: -0.02em;
      line-height: 1.15;
      font-variant-numeric: tabular-nums;
    }
    :host([data-tone='danger']) .value {
      color: var(--app-danger-fg);
    }
    .hint {
      grid-column: 1 / -1;
      color: var(--app-text-subtle);
      font-size: 0.75rem;
    }
    a {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-top: 1px solid var(--app-border-color);
      padding: 8px 18px;
      font-size: 0.8125rem;
      font-weight: 500;
    }
    a mat-icon {
      width: 16px;
      height: 16px;
      font-size: 16px;
    }
  `,
  template: `
    <div class="body">
      <span class="label">{{ label() }}</span>
      @if (icon()) {
        <span class="icon" aria-hidden="true"
          ><mat-icon>{{ icon() }}</mat-icon></span
        >
      }
      <span class="value">{{ value() }}</span>
      @if (hint()) {
        <span class="hint">{{ hint() }}</span>
      }
    </div>
    @if (link()) {
      <a [routerLink]="link()">{{ linkLabel() }}<mat-icon>arrow_forward</mat-icon></a>
    }
  `,
})
export class KpiCardComponent {
  readonly label = input.required<string>();
  readonly value = input<string | number>('–');
  readonly icon = input<string>('');
  readonly hint = input<string>('');
  readonly tone = input<StatusTone | 'primary'>('primary');
  readonly link = input<string | null>(null);
  readonly linkLabel = input<string>('View details');
}
