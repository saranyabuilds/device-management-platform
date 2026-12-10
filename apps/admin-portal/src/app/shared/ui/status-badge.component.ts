import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

export type StatusTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

/** Which tone each status value the APIs return is shown in. Unknown values are neutral. */
const STATUS_TONES: Record<string, StatusTone> = {
  ACTIVE: 'success',
  APPROVED: 'success',
  COMPLETED: 'success',
  HEALTHY: 'success',
  ISSUED: 'success',
  ONLINE: 'success',
  REGISTERED: 'success',
  SUCCESS: 'success',

  CERTIFICATE_ISSUED: 'info',
  IN_PROGRESS: 'info',
  SCHEDULED: 'info',

  EXPIRED: 'warning',
  PAUSED: 'warning',
  PENDING: 'warning',
  PENDING_ACTIVATION: 'warning',
  PENDING_APPROVAL: 'warning',
  RETRYING: 'warning',
  WARNING: 'warning',

  CRITICAL: 'danger',
  FAILED: 'danger',
  OFFLINE: 'danger',
  PERMANENTLY_FAILED: 'danger',
  REJECTED: 'danger',
  REVOKED: 'danger',
};

export function statusTone(status: string | null | undefined): StatusTone {
  return STATUS_TONES[(status ?? '').trim().toUpperCase()] ?? 'neutral';
}

/** Turns an API value such as PENDING_ACTIVATION into "Pending activation". */
export function humanizeStatus(status: string | null | undefined): string {
  const text = (status ?? '').trim().replace(/[_-]+/g, ' ').toLowerCase();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Unknown';
}

/** A coloured dot and label for any status value, in one consistent style. */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-status-badge',
  host: {
    class: 'status-badge',
    '[attr.data-tone]': 'resolvedTone()',
    '[attr.title]': 'status()',
  },
  styles: `
    :host {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 100%;
      border-radius: 999px;
      padding: 2px 10px 2px 8px;
      font-size: 0.75rem;
      font-weight: 600;
      line-height: 1.5;
      white-space: nowrap;
      background: var(--app-neutral-bg);
      color: var(--app-neutral-fg);
      --dot: var(--app-neutral-dot);
    }
    :host([data-tone='success']) {
      background: var(--app-success-bg);
      color: var(--app-success-fg);
      --dot: var(--app-success-dot);
    }
    :host([data-tone='warning']) {
      background: var(--app-warning-bg);
      color: var(--app-warning-fg);
      --dot: var(--app-warning-dot);
    }
    :host([data-tone='danger']) {
      background: var(--app-danger-bg);
      color: var(--app-danger-fg);
      --dot: var(--app-danger-dot);
    }
    :host([data-tone='info']) {
      background: var(--app-info-bg);
      color: var(--app-info-fg);
      --dot: var(--app-info-dot);
    }
    .dot {
      width: 6px;
      height: 6px;
      flex: none;
      border-radius: 50%;
      background: var(--dot);
    }
    .label {
      overflow: hidden;
      text-overflow: ellipsis;
    }
  `,
  template: `<span class="dot" aria-hidden="true"></span><span class="label">{{ text() }}</span>`,
})
export class StatusBadgeComponent {
  /** The raw value from the API, used to pick the tone. */
  readonly status = input<string | null | undefined>('');
  /** Text to show instead of the humanized status. */
  readonly label = input<string | null | undefined>(null);
  /** Overrides the tone picked from the status. */
  readonly tone = input<StatusTone | null>(null);

  protected readonly resolvedTone = computed(() => this.tone() ?? statusTone(this.status()));
  protected readonly text = computed(() => this.label() || humanizeStatus(this.status()));
}
