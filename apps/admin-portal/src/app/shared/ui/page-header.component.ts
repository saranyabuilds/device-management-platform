import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';

export interface Breadcrumb {
  readonly label: string;
  readonly route?: string | readonly unknown[];
}

/**
 * Page title, subtitle and breadcrumbs, with the page's main actions on the right.
 * Put action buttons inside the element: `<app-page-header title="Devices"><button …/></app-page-header>`.
 */
@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatIconModule, RouterLink],
  selector: 'app-page-header',
  styles: `
    :host {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-end;
      justify-content: space-between;
      gap: 12px 24px;
      margin-bottom: 20px;
    }
    .crumbs {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 2px;
      margin: 0 0 6px;
      padding: 0;
      list-style: none;
      color: var(--app-text-subtle);
      font-size: 0.8125rem;
    }
    .crumbs li {
      display: inline-flex;
      align-items: center;
    }
    .crumbs a {
      color: var(--app-text-muted);
    }
    .crumbs mat-icon {
      width: 16px;
      height: 16px;
      font-size: 16px;
    }
    h1 {
      margin: 0;
      font-size: 1.5rem;
      font-weight: 650;
      letter-spacing: -0.01em;
    }
    p {
      margin: 4px 0 0;
      color: var(--app-text-muted);
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .actions:empty {
      display: none;
    }
  `,
  template: `
    <div class="heading">
      @if (breadcrumbs().length) {
        <nav aria-label="Breadcrumb">
          <ol class="crumbs">
            @for (crumb of breadcrumbs(); track crumb.label; let last = $last) {
              <li>
                @if (crumb.route && !last) {
                  <a [routerLink]="crumb.route">{{ crumb.label }}</a>
                } @else {
                  <span [attr.aria-current]="last ? 'page' : null">{{ crumb.label }}</span>
                }
              </li>
              @if (!last) {
                <li aria-hidden="true"><mat-icon>chevron_right</mat-icon></li>
              }
            }
          </ol>
        </nav>
      }
      <h1>{{ title() }}</h1>
      @if (subtitle()) {
        <p>{{ subtitle() }}</p>
      }
    </div>
    <div class="actions"><ng-content /></div>
  `,
})
export class PageHeaderComponent {
  readonly title = input.required<string>();
  readonly subtitle = input<string>('');
  readonly breadcrumbs = input<readonly Breadcrumb[]>([]);
}
