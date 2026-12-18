import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { AuthService } from '../../core/auth/auth.service';
import { ApiService } from '../../core/http/api.service';
import { LiveStreamService } from '../../core/http/live-stream.service';
import { FakeLiveStream } from '../../core/http/testing/fake-live-stream';
import { DashboardPageComponent } from './dashboard-page.component';

const summary = {
  onlineDeviceCount: 3,
  offlineDeviceCount: 1,
  totalDevicesReporting: 4,
  firmwareDistribution: { '1.0.0': 2, '1.1.0': 1, '0.9.0': 1, unknown: 1 },
  healthAlerts: [
    {
      id: 'a-1',
      deviceId: 'dev-A',
      severity: 'WARNING',
      reason: 'Battery below 30%',
      status: 'OPEN',
    },
    {
      id: 'a-2',
      deviceId: 'dev-B',
      severity: 'CRITICAL',
      reason: 'Temperature above 75C',
      status: 'ACKNOWLEDGED',
    },
  ],
  recentTelemetry: [],
};

describe('DashboardPageComponent', () => {
  let campaigns: unknown = [{ status: 'ACTIVE' }, { status: 'PAUSED' }, { status: 'ACTIVE' }];
  const api = {
    get: jest.fn((path: string) => {
      if (path === 'campaigns') {
        return campaigns instanceof Error ? throwError(() => campaigns) : of(campaigns);
      }
      return of(summary);
    }),
  };
  let fixture: ComponentFixture<DashboardPageComponent>;
  let live: FakeLiveStream;

  const text = () => (fixture.nativeElement.textContent as string).replace(/\s+/g, ' ');

  beforeEach(async () => {
    live = new FakeLiveStream();
    campaigns = [{ status: 'ACTIVE' }, { status: 'PAUSED' }, { status: 'ACTIVE' }];
    api.get.mockClear();

    await TestBed.configureTestingModule({
      imports: [DashboardPageComponent],
      providers: [
        provideNoopAnimations(),
        provideRouter([]),
        { provide: ApiService, useValue: api },
        { provide: LiveStreamService, useValue: live },
        { provide: AuthService, useValue: { hasPermission: () => true } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(DashboardPageComponent);
    fixture.detectChanges();
  });

  afterEach(() => {
    fixture.destroy();
  });

  it('should put firmware distribution in the first row with the KPI cards', () => {
    const firstRow: HTMLElement = fixture.nativeElement.querySelector('.metrics-grid');
    expect(firstRow.querySelectorAll('app-kpi-card').length).toBe(4);
    expect(firstRow.querySelector('.distribution-card')?.textContent).toContain(
      'Firmware distribution',
    );
  });

  it('should list the top three firmware versions and count the rest', () => {
    const versions = Array.from(
      fixture.nativeElement.querySelectorAll('.bar-list .mono') as NodeListOf<HTMLElement>,
    ).map((label) => label.textContent?.trim());
    expect(versions).toEqual(['v1.0.0', 'v1.1.0', 'v0.9.0']);
    expect(text()).toContain('+1 more version');
  });

  it('should count active rollouts and sort critical alerts first', () => {
    expect(fixture.componentInstance.activeCampaigns).toBe(2);
    expect(fixture.componentInstance.healthAlerts[0].severity).toBe('CRITICAL');
  });

  it('should load once quietly, then follow the pushed summary and rollouts', () => {
    expect(api.get).toHaveBeenCalledWith('telemetry/summary', undefined, { silent: true });
    expect(api.get).toHaveBeenCalledWith('campaigns', undefined, { silent: true });

    live.push('telemetry/summary/stream', { ...summary, onlineDeviceCount: 4, healthAlerts: [] });
    live.push('campaigns/stream', [{ status: 'ACTIVE' }]);

    expect(fixture.componentInstance.summary?.onlineDeviceCount).toBe(4);
    expect(fixture.componentInstance.alertCount).toBe(0);
    expect(fixture.componentInstance.activeCampaigns).toBe(1);
  });

  it('should show the connection as lost when the summary stream fails, until it recovers', () => {
    live.fail('telemetry/summary/stream');
    fixture.detectChanges();
    expect(text()).toContain('Connection lost');

    live.push('telemetry/summary/stream', summary);
    fixture.detectChanges();
    expect(text()).not.toContain('Connection lost');
  });

  it('should keep the last rollout count when the campaign service stops answering', () => {
    live.fail('campaigns/stream');
    fixture.detectChanges();

    expect(fixture.componentInstance.activeCampaigns).toBe(2);
    expect(text()).toContain('Campaign service unavailable · last known');
  });

  it('should close the streams while paused and reopen them on resume', () => {
    fixture.componentInstance.togglePaused();
    expect(live.open.size).toBe(0);

    fixture.componentInstance.togglePaused();
    expect([...live.open.keys()].sort()).toEqual(['campaigns/stream', 'telemetry/summary/stream']);
  });

  it('should close the streams when the page closes', () => {
    fixture.destroy();
    expect(live.open.size).toBe(0);
  });
});
