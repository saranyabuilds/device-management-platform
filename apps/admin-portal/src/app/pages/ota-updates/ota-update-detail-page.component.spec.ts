import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { AuthService } from '../../core/auth/auth.service';
import { ApiService } from '../../core/http/api.service';
import { LiveStreamService } from '../../core/http/live-stream.service';
import { FakeLiveStream } from '../../core/http/testing/fake-live-stream';
import { ConfirmService } from '../../shared/ui/confirm-dialog.component';
import { OtaUpdateDetailPageComponent } from './ota-update-detail-page.component';

const campaign = {
  id: 'c1',
  name: 'Spring rollout',
  description: 'Sensor hubs to 1.0.1',
  firmwareId: 'fw1',
  status: 'PAUSED',
  scheduleAt: '2026-12-07T21:26:00.000Z',
  targetRules: [{ ruleType: 'version', operator: '=', value: '1.0.0' }],
  stages: [{ stageNumber: 1, stageName: 'Pilot', devicePercentage: 10, pauseCondition: 'manual' }],
  metadata: { pauseOnErrorRate: 10, autoRollback: false, enableAutoRetry: true, retryAttempts: 3 },
};

const report = {
  status: 'PAUSED',
  firmwareLabel: 'FMW2 v1.0.1',
  pauseReason: 'Paused automatically: 2 of 3 devices failed',
  totalDevices: 3,
  stats: { pending: 0, scheduled: 0, inProgress: 1, success: 0, failed: 2, permanentlyFailed: 0 },
  stages: [
    {
      stageId: 's1',
      stageNumber: 1,
      stageName: 'Pilot',
      devicePercentage: 10,
      pauseCondition: 'manual',
      state: 'IN_PROGRESS',
      devices: 3,
      success: 0,
      failed: 2,
    },
  ],
  deviceStatuses: [
    { deviceId: 'SN-1', status: 'FAILED', stageName: 'Pilot', lastUpdated: '2026-12-07T21:29:00Z' },
    { deviceId: 'SN-2', status: 'FAILED', stageName: 'Pilot', lastUpdated: '2026-12-07T21:29:00Z' },
    {
      deviceId: 'SN-3',
      status: 'IN_PROGRESS',
      stageName: 'Pilot',
      lastUpdated: '2026-12-07T21:29:00Z',
    },
  ],
  rollbackStats: { pending: 0, success: 0, failed: 0 },
  auditEntries: [
    {
      id: 'a1',
      eventType: 'CREATED',
      actor: 'system',
      timestamp: '2026-12-07T21:25:00Z',
      details: { version: '1.0.1' },
    },
  ],
};

describe('OtaUpdateDetailPageComponent', () => {
  const api = {
    get: jest.fn((path: string) => of(path.endsWith('/report') ? report : campaign)),
    post: jest.fn(() => of({})),
  };
  const confirm = { confirm: jest.fn(() => of(true)) };
  let fixture: ComponentFixture<OtaUpdateDetailPageComponent>;

  const text = () => (fixture.nativeElement.textContent as string).replace(/\s+/g, ' ');
  let permissions: string[] = [];
  const auth = { hasPermission: (permission: string) => permissions.includes(permission) };
  const headerButtons = (target: ComponentFixture<OtaUpdateDetailPageComponent>) =>
    Array.from(
      target.nativeElement.querySelectorAll('app-page-header button') as NodeListOf<HTMLElement>,
    ).map((button) => button.textContent?.trim());

  let live: FakeLiveStream;

  beforeEach(async () => {
    live = new FakeLiveStream();
    permissions = ['CAMPAIGN_READ', 'CAMPAIGN_WRITE'];
    api.get.mockClear();
    api.post.mockClear();
    confirm.confirm.mockReset();
    confirm.confirm.mockReturnValue(of(true));

    await TestBed.configureTestingModule({
      imports: [OtaUpdateDetailPageComponent],
      providers: [
        provideNoopAnimations(),
        provideRouter([]),
        { provide: ApiService, useValue: api },
        { provide: LiveStreamService, useValue: live },
        { provide: ConfirmService, useValue: confirm },
        { provide: AuthService, useValue: auth },
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: new Map([['id', 'c1']]) } } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(OtaUpdateDetailPageComponent);
    fixture.detectChanges();
  });

  afterEach(() => {
    fixture.destroy();
  });

  it('should show the campaign, its progress, stages, targets and activity', () => {
    expect(text()).toContain('Spring rollout');
    expect(text()).toContain('Paused automatically: 2 of 3 devices failed');
    expect(text()).toContain('0 of 3 devices updated, 2 failed');
    expect(text()).toContain('Pilot');
    expect(text()).toContain('Current firmware version');
    expect(text()).toContain('Campaign created for v1.0.1');
  });

  it('should only offer the actions that apply to a paused campaign', () => {
    const buttons = headerButtons(fixture);
    expect(buttons).toContain('play_arrowResume');
    expect(buttons).toContain('refreshRetry failed devices');
    expect(buttons.some((label) => label?.includes('Pause'))).toBe(false);
  });

  it('should offer no campaign actions to a user who can only view campaigns', () => {
    permissions = ['CAMPAIGN_READ'];
    const viewer = TestBed.createComponent(OtaUpdateDetailPageComponent);
    viewer.detectChanges();

    expect(viewer.nativeElement.textContent).toContain('Spring rollout');
    expect(headerButtons(viewer)).toEqual([]);
    viewer.destroy();
  });

  it('should filter the device table', () => {
    const rows = () => fixture.nativeElement.querySelectorAll('.data-table tbody tr').length;
    const filterButton = (label: string) =>
      Array.from(
        fixture.nativeElement.querySelectorAll(
          '.segmented button',
        ) as NodeListOf<HTMLButtonElement>,
      ).find((button) => button.textContent?.includes(label)) as HTMLButtonElement;
    expect(rows()).toBe(3);

    filterButton('Failed').click();
    fixture.detectChanges();
    expect(rows()).toBe(2);

    filterButton('In progress').click();
    fixture.detectChanges();
    expect(rows()).toBe(1);
  });

  it('should load once, then follow the pushed campaign and report', () => {
    expect(api.get).toHaveBeenCalledWith('campaigns/c1', undefined, { silent: false });
    expect(live.watch).toHaveBeenCalledWith('campaigns/c1/stream');

    live.push('campaigns/c1/stream', {
      campaign: { ...campaign, name: 'Summer rollout' },
      report,
    });
    fixture.detectChanges();

    expect(text()).toContain('Summer rollout');
  });

  it('should keep showing data, with a notice, when the stream fails', () => {
    live.fail('campaigns/c1/stream');
    fixture.detectChanges();

    expect(text()).toContain('Spring rollout');
    expect(text()).toContain('Connection lost');
  });

  it('should ask before cancelling, and cancel only when confirmed', () => {
    confirm.confirm.mockReturnValueOnce(of(false));
    fixture.componentInstance.cancel();
    expect(api.post).not.toHaveBeenCalled();

    fixture.componentInstance.cancel();
    expect(api.post).toHaveBeenCalledWith('campaigns/c1/cancel', {});
  });
});
