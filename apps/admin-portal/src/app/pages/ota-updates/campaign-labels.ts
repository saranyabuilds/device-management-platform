import type { StatusTone } from '../../shared/ui/status-badge.component';

/** Human-readable labels for campaign settings, shared by the create and detail pages. */
export interface Option {
  value: string;
  label: string;
}

export const RULE_TYPES: (Option & { hint: string })[] = [
  { value: 'model', label: 'Device model', hint: 'Model ID, for example SENSOR-HUB-X1' },
  {
    value: 'version',
    label: 'Current firmware version',
    hint: 'Semantic version, for example 2.0.0',
  },
  { value: 'location', label: 'Location', hint: 'Site or city, for example berlin' },
  { value: 'group', label: 'Customer', hint: 'Customer ID, for example demo-customer' },
  {
    value: 'last_reported',
    label: 'Last reported',
    hint: 'ISO date, for example 2026-12-01T00:00:00Z',
  },
  { value: 'tags', label: 'Tag', hint: 'Tag value, for example beta' },
];

export const OPERATORS: Option[] = [
  { value: '=', label: 'equals' },
  { value: '<', label: 'is less than' },
  { value: '<=', label: 'is less than or equal to' },
  { value: '>', label: 'is greater than' },
  { value: '>=', label: 'is greater than or equal to' },
  { value: 'contains', label: 'contains' },
  { value: 'in', label: 'is one of (comma-separated)' },
];

export const PAUSE_CONDITIONS: Option[] = [
  { value: 'none', label: 'Continue automatically' },
  { value: 'manual', label: 'Wait for manual approval' },
];

export const CAMPAIGN_STATUS_LABELS: Record<string, string> = {
  DRAFT: 'Draft',
  PENDING_APPROVAL: 'Waiting for approval',
  SCHEDULED: 'Scheduled',
  ACTIVE: 'Rolling out',
  PAUSED: 'Paused',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
};

/** Campaign statuses read differently from device statuses: a live rollout is "in progress". */
export const CAMPAIGN_TONES: Record<string, StatusTone> = {
  DRAFT: 'neutral',
  PENDING_APPROVAL: 'warning',
  SCHEDULED: 'info',
  ACTIVE: 'info',
  PAUSED: 'warning',
  COMPLETED: 'success',
  CANCELLED: 'neutral',
};

export const DEVICE_STATUS_LABELS: Record<string, string> = {
  PENDING: 'Waiting for its stage',
  SCHEDULED: 'Update sent',
  IN_PROGRESS: 'Installing',
  SUCCESS: 'Updated',
  FAILED: 'Failed',
  PAUSED: 'Paused',
  RETRYING: 'Retrying',
  EXCLUDED: 'Excluded',
  PERMANENTLY_FAILED: 'Failed (no retries left)',
};

export function labelFor(options: Option[], value: string): string {
  return options.find((option) => option.value === value)?.label ?? value;
}
