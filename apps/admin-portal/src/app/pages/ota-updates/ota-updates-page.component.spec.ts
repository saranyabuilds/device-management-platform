import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { ApiService } from '../../core/http/api.service';
import { LiveStreamService } from '../../core/http/live-stream.service';
import { FakeLiveStream } from '../../core/http/testing/fake-live-stream';
import { OtaUpdatesPageComponent } from './ota-updates-page.component';

const campaigns = [
  {
    id: 'c1',
    name: 'Pilot hubs',
    status: 'ACTIVE',
    firmwareId: 'fw1',
    targetRules: [{ ruleType: 'model', operator: '=', value: 'SENSOR-HUB-X1' }],
    stages: [{ stageNumber: 1, stageName: 'Pilot', devicePercentage: 10 }],
  },
  {
    id: 'c2',
    name: 'Thermostats',
    description: 'Winter fix',
    status: 'PAUSED',
    firmwareId: 'fw2',
    metadata: { pauseReason: 'Too many failures' },
  },
  { id: 'c3', name: 'Old rollout', status: 'COMPLETED', firmwareId: 'fw1' },
];

describe('OtaUpdatesPageComponent', () => {
  const api = {
    get: jest.fn(() => of(campaigns)),
    getFirmwareCatalog: jest.fn(() => of([{ id: 'fw1', modelId: 'FMW1', version: '1.0.0' }])),
  };
  let fixture: ComponentFixture<OtaUpdatesPageComponent>;
  let live: FakeLiveStream;

  const rows = () =>
    Array.from(
      fixture.nativeElement.querySelectorAll('.campaign-link') as NodeListOf<HTMLElement>,
    ).map((link) => link.textContent?.trim());
  const text = () => (fixture.nativeElement.textContent as string).replace(/\s+/g, ' ');

  beforeEach(async () => {
    live = new FakeLiveStream();
    api.get.mockClear();
    api.get.mockImplementation(() => of(campaigns));

    await TestBed.configureTestingModule({
      imports: [OtaUpdatesPageComponent],
      providers: [
        provideNoopAnimations(),
        provideRouter([]),
        { provide: ApiService, useValue: api },
        { provide: LiveStreamService, useValue: live },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(OtaUpdatesPageComponent);
    fixture.detectChanges();
  });

  afterEach(() => {
    fixture.destroy();
  });

  it('should list campaigns with targets, stages, firmware names and pause reasons', () => {
    expect(rows()).toEqual(['Pilot hubs', 'Thermostats', 'Old rollout']);
    expect(text()).toContain('Device model equals SENSOR-HUB-X1');
    expect(text()).toContain('Pilot 10%');
    expect(text()).toContain('FMW1 v1.0.0');
    expect(text()).toContain('Too many failures');
  });

  it('should show one status tab per status present, with counts', () => {
    const tabs = Array.from(
      fixture.nativeElement.querySelectorAll('.status-tab') as NodeListOf<HTMLElement>,
    ).map((tab) => tab.textContent?.replace(/\s+/g, ' ').trim());
    expect(tabs).toEqual(['All 3', 'Rolling out 1', 'Paused 1', 'Completed 1']);
  });

  it('should filter by status and by search text', () => {
    const tab = (label: string) =>
      Array.from(
        fixture.nativeElement.querySelectorAll('.status-tab') as NodeListOf<HTMLButtonElement>,
      ).find((button) => button.textContent?.includes(label)) as HTMLButtonElement;
    const search: HTMLInputElement = fixture.nativeElement.querySelector(
      'input[name="campaignSearch"]',
    );
    const type = (value: string) => {
      search.value = value;
      search.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };

    tab('Paused').click();
    fixture.detectChanges();
    expect(rows()).toEqual(['Thermostats']);

    tab('All').click();
    type('winter');
    expect(rows()).toEqual(['Thermostats']);

    type('nothing like this');
    expect(text()).toContain('No campaigns match.');
  });

  it('should follow the pushed list, and keep it when the stream fails', () => {
    live.push('campaigns/stream', campaigns.slice(0, 1));
    fixture.detectChanges();
    expect(rows()).toEqual(['Pilot hubs']);

    live.fail('campaigns/stream');
    fixture.detectChanges();
    expect(rows()).toEqual(['Pilot hubs']);
    expect(text()).toContain('Connection lost');
  });

  it('should close the stream when the page closes', () => {
    fixture.destroy();
    expect(live.open.size).toBe(0);
  });
});
