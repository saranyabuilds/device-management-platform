import { BreakpointObserver, BreakpointState } from '@angular/cdk/layout';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter, Router } from '@angular/router';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { AuthService } from '../../core/auth/auth.service';
import { AdminShellComponent } from './admin-shell.component';

describe('AdminShellComponent', () => {
  const authService = {
    currentUser$: of({
      displayName: 'Admin User',
      email: 'admin@example.com',
      roles: ['SUPER_ADMIN'],
      permissions: ['ROLE_MANAGE', 'DEVICE_READ', 'AUDIT_READ'],
    }),
    hasPermission: jest.fn<boolean, [string]>(() => true),
    logout: jest.fn(),
  };
  const breakpointObserver = {
    observe: jest.fn(() => of({ matches: false, breakpoints: {} } satisfies BreakpointState)),
    isMatched: jest.fn(() => false),
  };

  beforeEach(async () => {
    localStorage.clear();
    authService.logout.mockReset();
    authService.hasPermission.mockReset();
    authService.hasPermission.mockImplementation(() => true);
    breakpointObserver.observe.mockClear();
    breakpointObserver.isMatched.mockClear();

    await TestBed.configureTestingModule({
      imports: [AdminShellComponent],
      providers: [
        provideNoopAnimations(),
        provideRouter([]),
        { provide: AuthService, useValue: authService },
        { provide: BreakpointObserver, useValue: breakpointObserver },
      ],
    }).compileComponents();
  });

  const text = (fixture: { nativeElement: HTMLElement }) =>
    fixture.nativeElement.textContent?.replace(/\s+/g, ' ') ?? '';

  it('should create the responsive shell with the product name and signed-in user', () => {
    const fixture = TestBed.createComponent(AdminShellComponent);
    fixture.detectChanges();

    expect(fixture.componentInstance).toBeTruthy();
    expect(text(fixture)).toContain('Device Management');
    expect(text(fixture)).toContain('Admin User');
    expect(text(fixture)).toContain('Super admin');
  });

  it('should group navigation into sections', () => {
    const fixture = TestBed.createComponent(AdminShellComponent);
    fixture.detectChanges();

    const headings = Array.from(
      fixture.nativeElement.querySelectorAll('.shell__nav-heading') as NodeListOf<HTMLElement>,
    ).map((heading) => heading.textContent?.trim());
    expect(headings).toEqual(['Fleet', 'Software', 'Administration']);
    expect(fixture.nativeElement.querySelectorAll('.shell__nav-item').length).toBe(7);
  });

  it('should hide nav items, and a group left empty, without the permission', () => {
    authService.hasPermission.mockImplementation(
      (permission: string) => permission !== 'DEVICE_READ',
    );
    const fixture = TestBed.createComponent(AdminShellComponent);
    fixture.detectChanges();

    const labels = text(fixture);
    expect(labels).not.toContain('Devices');
    expect(fixture.nativeElement.querySelector('.shell__search')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.shell__nav-item').length).toBe(6);
  });

  it('should link the product name and logo to the dashboard', () => {
    const fixture = TestBed.createComponent(AdminShellComponent);
    fixture.detectChanges();

    const brand: HTMLAnchorElement = fixture.nativeElement.querySelector('a.shell__brand');
    expect(brand.getAttribute('href')).toBe('/dashboard');
    expect(brand.textContent).toContain('Admin Console');
  });

  it('should search devices by serial number from the top bar', () => {
    const fixture = TestBed.createComponent(AdminShellComponent);
    const router = TestBed.inject(Router);
    const navigate = jest.spyOn(router, 'navigate').mockResolvedValue(true);
    fixture.detectChanges();

    fixture.componentInstance.searchTerm.set('  SN-001 ');
    fixture.componentInstance.searchDevices();

    expect(navigate).toHaveBeenCalledWith(['/devices'], {
      queryParams: { serialNumber: 'SN-001' },
    });
    expect(fixture.componentInstance.searchTerm()).toBe('');
  });

  it('should not search for blank text', () => {
    const fixture = TestBed.createComponent(AdminShellComponent);
    const navigate = jest.spyOn(TestBed.inject(Router), 'navigate');

    fixture.componentInstance.searchTerm.set('   ');
    fixture.componentInstance.searchDevices();

    expect(navigate).not.toHaveBeenCalled();
  });

  it('should collapse the sidebar and remember the choice', () => {
    const fixture = TestBed.createComponent(AdminShellComponent);
    fixture.detectChanges();

    fixture.componentInstance.toggleCollapsed();
    fixture.detectChanges();

    expect(fixture.componentInstance.navCollapsed()).toBe(true);
    expect(localStorage.getItem('admin-portal.nav-collapsed')).toBe('true');
    expect(fixture.nativeElement.querySelector('.shell__nav-heading')).toBeNull();
  });

  it('should build initials from the display name', () => {
    const fixture = TestBed.createComponent(AdminShellComponent);
    const shell = fixture.componentInstance;

    expect(
      shell.initials({ displayName: 'Admin User', email: '', roles: [], permissions: [] }),
    ).toBe('AU');
    expect(shell.initials(null)).toBe('A');
  });

  it('should delegate logout to AuthService', () => {
    const fixture = TestBed.createComponent(AdminShellComponent);

    fixture.componentInstance.logout();

    expect(authService.logout).toHaveBeenCalled();
  });
});
