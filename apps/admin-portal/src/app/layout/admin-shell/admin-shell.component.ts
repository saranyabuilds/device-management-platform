import { AsyncPipe } from '@angular/common';
import { Component, ElementRef, inject, signal, viewChild } from '@angular/core';
import { BreakpointObserver, Breakpoints } from '@angular/cdk/layout';
import { FormsModule } from '@angular/forms';
import { MatSidenav } from '@angular/material/sidenav';
import { MatTooltipModule } from '@angular/material/tooltip';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { map, shareReplay } from 'rxjs';
import { environment } from '../../../environments/environment';
import { AdminUser, AuthService } from '../../core/auth/auth.service';
import { MaterialModule } from '../../shared/material/material.module';
import { NavGroup } from '../navigation/nav-item.model';
import { ADMIN_NAV_GROUPS } from '../navigation/nav.config';

const NAV_COLLAPSED_KEY = 'admin-portal.nav-collapsed';

@Component({
  imports: [
    AsyncPipe,
    FormsModule,
    MaterialModule,
    MatTooltipModule,
    RouterLink,
    RouterLinkActive,
    RouterOutlet,
  ],
  selector: 'app-admin-shell',
  styleUrl: './admin-shell.component.scss',
  templateUrl: './admin-shell.component.html',
  host: {
    '(document:keydown)': 'onKeydown($event)',
  },
})
export class AdminShellComponent {
  private readonly authService = inject(AuthService);
  private readonly breakpointObserver = inject(BreakpointObserver);
  private readonly router = inject(Router);
  private readonly searchInput = viewChild<ElementRef<HTMLInputElement>>('searchInput');

  readonly productName = 'Device Management';
  readonly environmentName = environment.environmentName;
  readonly searchShortcut = /mac|iphone|ipad/i.test(globalThis.navigator?.userAgent ?? '')
    ? '⌘K'
    : 'Ctrl K';
  readonly navGroups: readonly NavGroup[] = ADMIN_NAV_GROUPS;
  readonly currentUser$ = this.authService.currentUser$;
  readonly isHandset$ = this.breakpointObserver
    .observe([Breakpoints.Handset, Breakpoints.TabletPortrait])
    .pipe(
      map((state) => state.matches),
      shareReplay({ bufferSize: 1, refCount: true }),
    );

  /** Desktop only: the sidebar shows icons alone. */
  readonly navCollapsed = signal(readCollapsed());
  readonly searchTerm = signal('');

  logout(): void {
    this.authService.logout();
  }

  hasPermission(permission?: string): boolean {
    return !permission || this.authService.hasPermission(permission);
  }

  /** The items of a nav group that the user has permission to see. */
  visibleItems(group: NavGroup) {
    return group.items.filter((item) => this.hasPermission(item.permission));
  }

  closeNavigation(drawer: MatSidenav): void {
    if (this.breakpointObserver.isMatched([Breakpoints.Handset, Breakpoints.TabletPortrait])) {
      void drawer.close();
    }
  }

  toggleCollapsed(): void {
    const next = !this.navCollapsed();
    this.navCollapsed.set(next);
    try {
      localStorage.setItem(NAV_COLLAPSED_KEY, String(next));
    } catch {
      // Storage can be unavailable (private mode); the choice then lasts for this visit only.
    }
  }

  /** Finds devices whose serial number contains the search text. */
  searchDevices(): void {
    const serialNumber = this.searchTerm().trim();
    if (!serialNumber) return;
    void this.router.navigate(['/devices'], { queryParams: { serialNumber } });
    this.searchTerm.set('');
    this.searchInput()?.nativeElement.blur();
  }

  initials(user: AdminUser | null): string {
    const source = user?.displayName?.trim() || user?.email || 'Admin';
    const parts = source.split(/[\s@.]+/).filter(Boolean);
    return ((parts[0]?.[0] ?? 'A') + (parts[1]?.[0] ?? '')).toUpperCase();
  }

  roleLabel(user: AdminUser | null): string {
    const role = user?.roles?.[0];
    if (!role) return '';
    const text = role.replace(/_/g, ' ').toLowerCase();
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  /** Ctrl+K or ⌘K focuses the device search. */
  onKeydown(event: KeyboardEvent): void {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      const input = this.searchInput()?.nativeElement;
      if (input) {
        event.preventDefault();
        input.focus();
        input.select();
      }
    }
  }
}

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(NAV_COLLAPSED_KEY) === 'true';
  } catch {
    return false;
  }
}
