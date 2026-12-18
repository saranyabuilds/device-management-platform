import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter, Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { ApiService } from '../../core/http/api.service';
import { OtaUpdateCreatePageComponent } from './ota-update-create-page.component';

describe('OtaUpdateCreatePageComponent', () => {
  let fixture: ComponentFixture<OtaUpdateCreatePageComponent>;
  let page: OtaUpdateCreatePageComponent;
  let router: Router;
  const api = {
    getFirmwareCatalog: jest.fn(() =>
      of([
        { id: 'fw-1', modelId: 'SENSOR-HUB-X1', version: '1.1.0', isApproved: true },
        { id: 'fw-2', modelId: 'SENSOR-HUB-X1', version: '1.2.0', isApproved: false },
      ]),
    ),
    post: jest.fn((_path: string, _body: unknown) => of({ id: 'c-9' })),
  };

  const text = () => (fixture.nativeElement.textContent as string).replace(/\s+/g, ' ');

  /** Firmware, start time, the pre-filled model rule and one stage: a complete form. */
  function fillIn(): void {
    page.campaign.firmwareId = 'fw-1';
    page.onFirmwareSelected();
    page.scheduleAtLocal = '2027-03-01T09:30';
    page.addStage();
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    await TestBed.configureTestingModule({
      imports: [OtaUpdateCreatePageComponent],
      providers: [
        provideNoopAnimations(),
        provideRouter([]),
        { provide: ApiService, useValue: api },
      ],
    }).compileComponents();
    router = TestBed.inject(Router);
    jest.spyOn(router, 'navigate').mockResolvedValue(true);
    fixture = TestBed.createComponent(OtaUpdateCreatePageComponent);
    page = fixture.componentInstance;
    fixture.detectChanges();
  });

  afterEach(() => fixture.destroy());

  it('offers only approved firmware', () => {
    expect(page.approvedFirmware.map((fw) => fw.id)).toEqual(['fw-1']);
  });

  it('says so when no firmware is approved yet', async () => {
    api.getFirmwareCatalog.mockReturnValueOnce(of([]));
    const empty = TestBed.createComponent(OtaUpdateCreatePageComponent);
    empty.detectChanges();

    expect(empty.nativeElement.textContent).toContain('No approved firmware yet');
    empty.destroy();
  });

  it('pre-fills a model rule and a name from the chosen firmware, once', () => {
    page.campaign.firmwareId = 'fw-1';
    page.onFirmwareSelected();
    page.onFirmwareSelected();

    expect(page.campaign.targetRules).toEqual([
      { ruleType: 'model', operator: '=', value: 'SENSOR-HUB-X1' },
    ]);
    expect(page.campaign.name).toBe('SENSOR-HUB-X1 v1.1.0 rollout');
  });

  it('adds rules only with a value, trimmed, and removes them', () => {
    page.newRule = { ruleType: 'region', operator: '=', value: '   ' };
    page.addRule();
    expect(page.campaign.targetRules).toEqual([]);

    page.newRule = { ruleType: 'region', operator: '=', value: ' eu-west ' };
    page.addRule();
    expect(page.campaign.targetRules).toEqual([
      { ruleType: 'region', operator: '=', value: 'eu-west' },
    ]);
    expect(page.newRule.value).toBe('');

    page.removeRule(0);
    expect(page.campaign.targetRules).toEqual([]);
  });

  it('numbers stages in order, refuses a percentage out of range, and renumbers on removal', () => {
    expect(page.newStage).toEqual({
      stageNumber: 1,
      stageName: 'Pilot',
      devicePercentage: 10,
      pauseCondition: 'manual',
    });
    page.addStage();
    page.newStage.devicePercentage = 0;
    page.addStage();
    expect(page.campaign.stages.length).toBe(1);

    page.newStage.devicePercentage = 50;
    page.addStage();
    page.addStage();
    expect(
      page.campaign.stages.map((s) => [s.stageNumber, s.stageName, s.devicePercentage]),
    ).toEqual([
      [1, 'Pilot', 10],
      [2, 'Stage 2', 50],
      [3, 'Stage 3', 100],
    ]);

    page.removeStage(0);
    expect(page.campaign.stages.map((s) => [s.stageNumber, s.stageName])).toEqual([
      [1, 'Stage 2'],
      [2, 'Stage 3'],
    ]);
  });

  it('lists what is missing and does not submit an incomplete form', () => {
    fixture.detectChanges();
    expect(page.missingItems()).toEqual([
      'campaign name',
      'firmware',
      'start time',
      'at least one target rule',
      'at least one stage',
    ]);
    expect(text()).toContain('Complete: campaign name, firmware');

    page.submit();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('sends the campaign with its rollout settings and opens it', () => {
    fillIn();
    page.campaign.pauseOnErrorRate = 25;
    page.campaign.autoRollback = true;
    expect(page.canSubmit()).toBe(true);

    page.submit();

    const [path, body] = api.post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('campaigns');
    expect(body).toMatchObject({
      name: 'SENSOR-HUB-X1 v1.1.0 rollout',
      firmwareId: 'fw-1',
      targetModelIds: ['SENSOR-HUB-X1'],
      targetRules: [{ ruleType: 'model', operator: '=', value: 'SENSOR-HUB-X1' }],
      stages: [{ stageNumber: 1, stageName: 'Pilot', devicePercentage: 10 }],
      // The local time entered, as UTC.
      scheduleAt: new Date('2027-03-01T09:30').toISOString(),
      metadata: { pauseOnErrorRate: 25, autoRollback: true, retryAttempts: 3 },
    });
    expect(router.navigate).toHaveBeenCalledWith(['/ota-updates', 'c-9']);
  });

  it('shows the reason when the API refuses, and allows another try', () => {
    fillIn();
    api.post.mockReturnValueOnce(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 400,
            error: { message: 'pauseOnErrorRate out of range' },
          }),
      ),
    );

    page.submit();
    fixture.detectChanges();

    expect(text()).toContain('Unable to create campaign: pauseOnErrorRate out of range');
    expect(page.canSubmit()).toBe(true);
    expect(router.navigate).not.toHaveBeenCalled();
  });
});
