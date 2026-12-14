import { HttpHeaders, HttpResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter } from '@angular/router';
import { Observable, of, throwError } from 'rxjs';
import { ApiService } from '../../core/http/api.service';
import { NotificationService } from '../../core/notifications/notification.service';
import { AuditEvent, AuditLogsPageComponent, dayBoundary } from './audit-logs-page.component';

const event = (overrides: Partial<AuditEvent>): AuditEvent => ({
  id: 'e-1',
  occurredAt: '2026-12-14T10:00:00.000Z',
  actor: 'admin@example.com',
  actorName: 'Platform Admin',
  ipAddress: '203.0.113.7',
  source: 'firmware',
  action: 'APPROVE',
  resourceType: 'firmware',
  resourceId: 'fw-1',
  resourceName: 'SENSOR-HUB-X1 2.1.0',
  details: { version: '2.1.0' },
  ...overrides,
});

describe('AuditLogsPageComponent', () => {
  let fixture: ComponentFixture<AuditLogsPageComponent>;
  let page: Observable<unknown>;
  const api = {
    get: jest.fn((path: string) =>
      path === 'audit-logs/filters'
        ? of({
            sources: ['firmware', 'campaign'],
            actions: ['APPROVE', 'CREATED'],
            actors: ['admin@example.com'],
          })
        : page,
    ),
    downloadWithHeaders: jest.fn(),
  };
  const notifications = { showError: jest.fn(), showInfo: jest.fn() };

  const render = async () => {
    await TestBed.configureTestingModule({
      imports: [AuditLogsPageComponent],
      providers: [
        provideNoopAnimations(),
        provideRouter([]),
        { provide: ApiService, useValue: api },
        { provide: NotificationService, useValue: notifications },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(AuditLogsPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(() => {
    jest.clearAllMocks();
    page = of({
      items: [
        event({}),
        event({
          id: 'e-2',
          source: 'campaign',
          action: 'CANCELLED',
          resourceType: 'campaign',
          resourceId: 'c-1',
          resourceName: 'Pilot rollout',
          details: { reason: 'Stop rollout' },
        }),
      ],
      total: 2,
      page: 0,
      pageSize: 25,
    });
  });

  it('lists entries with the user, action, resource and a readable summary', async () => {
    await render();
    const rows = fixture.nativeElement.querySelectorAll('tr.event-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Platform Admin');
    expect(rows[0].textContent).toContain('Version 2.1.0 approved for release');
    expect(rows[1].textContent).toContain('Cancelled: Stop rollout');
    expect(rows[1].querySelector('a')?.getAttribute('href')).toBe('/ota-updates/c-1');
    expect(text()).toContain('Showing 2 of 2 entries');
  });

  it('shows full details, address and entry ID when a row is opened', async () => {
    await render();
    fixture.nativeElement.querySelector('tr.event-row').click();
    fixture.detectChanges();
    const details = fixture.nativeElement.querySelector('tr.details-row').textContent;
    expect(details).toContain('203.0.113.7');
    expect(details).toContain('e-1');
    expect(details).toContain('"version": "2.1.0"');
  });

  it('sends the filters, with dates as whole local days', async () => {
    await render();
    const component = fixture.componentInstance;
    component.updateFilters({ from: '2026-12-01', to: '2026-12-02', search: ' pilot ' });
    component.selectAndApply({ source: 'campaign' });

    expect(api.get).toHaveBeenLastCalledWith('audit-logs', {
      from: dayBoundary('2026-12-01', 'start'),
      to: dayBoundary('2026-12-02', 'end'),
      source: 'campaign',
      search: 'pilot',
      page: 0,
      pageSize: 25,
    });
  });

  it('explains a missing permission instead of a generic error', async () => {
    page = throwError(() => ({ status: 403 }));
    await render();
    expect(text()).toContain('You do not have access to the audit log.');
  });

  it('exports CSV with the file name the server gives', async () => {
    await render();
    const click = jest.fn();
    const anchor = { click, href: '', download: '' } as unknown as HTMLAnchorElement;
    const createElement = document.createElement.bind(document);
    jest
      .spyOn(document, 'createElement')
      .mockImplementation((tag: string) => (tag === 'a' ? anchor : createElement(tag)));
    URL.createObjectURL = jest.fn(() => 'blob:csv');
    URL.revokeObjectURL = jest.fn();
    api.downloadWithHeaders.mockReturnValue(
      of(
        new HttpResponse({
          body: new Blob(['csv']),
          headers: new HttpHeaders({
            'Content-Disposition': 'attachment; filename="audit-log-2026-12-14.csv"',
            'X-Audit-Export-Truncated': 'true',
          }),
        }),
      ),
    );

    fixture.componentInstance.exportCsv();

    expect(anchor.download).toBe('audit-log-2026-12-14.csv');
    expect(click).toHaveBeenCalled();
    expect(notifications.showInfo).toHaveBeenCalledWith(expect.stringContaining('10,000'));
    jest.restoreAllMocks();
  });
});

describe('dayBoundary', () => {
  it('covers the whole day in local time', () => {
    const start = new Date(dayBoundary('2026-12-01', 'start') as string);
    const end = new Date(dayBoundary('2026-12-01', 'end') as string);
    expect([start.getHours(), start.getMinutes()]).toEqual([0, 0]);
    expect([end.getHours(), end.getMinutes(), end.getSeconds()]).toEqual([23, 59, 59]);
  });

  it('ignores anything that is not a date', () => {
    expect(dayBoundary('', 'start')).toBeNull();
    expect(dayBoundary('yesterday', 'end')).toBeNull();
  });
});
