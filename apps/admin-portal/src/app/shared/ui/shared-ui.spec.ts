import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { parseApiTime, relativeTime } from './relative-time.pipe';
import { humanizeStatus, StatusBadgeComponent, statusTone } from './status-badge.component';
import { PageHeaderComponent } from './page-header.component';
import { StatePanelComponent } from './state-panel.component';

describe('status helpers', () => {
  it('should pick a tone for known statuses, ignoring case and spaces', () => {
    expect(statusTone('ONLINE')).toBe('success');
    expect(statusTone(' offline ')).toBe('danger');
    expect(statusTone('PENDING_ACTIVATION')).toBe('warning');
    expect(statusTone('IN_PROGRESS')).toBe('info');
  });

  it('should show unknown and empty statuses as neutral', () => {
    expect(statusTone('SOMETHING_NEW')).toBe('neutral');
    expect(statusTone(null)).toBe('neutral');
  });

  it('should humanize API values', () => {
    expect(humanizeStatus('PENDING_ACTIVATION')).toBe('Pending activation');
    expect(humanizeStatus('ONLINE')).toBe('Online');
    expect(humanizeStatus('')).toBe('Unknown');
  });
});

describe('relativeTime', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');

  it('should describe recent and older times', () => {
    expect(relativeTime('2026-12-10T11:59:55Z', now)).toBe('just now');
    expect(relativeTime('2026-12-10T11:57:00Z', now)).toBe('3 min. ago');
    expect(relativeTime('2026-12-08T12:00:00Z', now)).toBe('2 days ago');
  });

  it('should read device-api times without a zone as UTC', () => {
    expect(parseApiTime('2026-12-10T11:57:00.123')?.toISOString()).toBe('2026-12-10T11:57:00.123Z');
    expect(relativeTime('2026-12-10T11:57:00', now)).toBe('3 min. ago');
    expect(parseApiTime('2026-12-10T11:57:00+01:00')?.toISOString()).toBe(
      '2026-12-10T10:57:00.000Z',
    );
  });

  it('should return an empty string for missing or invalid values', () => {
    expect(relativeTime(null, now)).toBe('');
    expect(relativeTime('not a date', now)).toBe('');
  });
});

@Component({
  imports: [PageHeaderComponent, StatePanelComponent, StatusBadgeComponent],
  template: `
    <app-page-header
      title="Devices"
      subtitle="All devices"
      [breadcrumbs]="[{ label: 'Fleet', route: '/dashboard' }, { label: 'Devices' }]"
    >
      <button type="button" id="action">Export</button>
    </app-page-header>
    <app-status-badge status="OFFLINE" />
    <app-status-badge status="ACTIVE" label="Rolling out" tone="info" />
    <app-state-panel kind="error" title="Unable to load." message="Try again.">
      <button type="button" id="retry">Retry</button>
    </app-state-panel>
  `,
})
class HostComponent {}

describe('shared UI components', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideRouter([])],
    }).compileComponents();
  });

  it('should render the page header with breadcrumbs and projected actions', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const header: HTMLElement = fixture.nativeElement.querySelector('app-page-header');

    expect(header.querySelector('h1')?.textContent).toBe('Devices');
    expect(header.querySelector('.crumbs a')?.textContent).toBe('Fleet');
    expect(header.querySelector('[aria-current="page"]')?.textContent).toBe('Devices');
    expect(header.querySelector('#action')).not.toBeNull();
  });

  it('should render badges with a tone and a readable label', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const badges = fixture.nativeElement.querySelectorAll('app-status-badge');

    expect(badges[0].getAttribute('data-tone')).toBe('danger');
    expect(badges[0].textContent.trim()).toBe('Offline');
    expect(badges[1].getAttribute('data-tone')).toBe('info');
    expect(badges[1].textContent.trim()).toBe('Rolling out');
  });

  it('should render an error state as an alert with its actions', () => {
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const panel: HTMLElement = fixture.nativeElement.querySelector('app-state-panel');

    expect(panel.getAttribute('role')).toBe('alert');
    expect(panel.textContent).toContain('Unable to load.');
    expect(panel.querySelector('#retry')).not.toBeNull();
  });
});
