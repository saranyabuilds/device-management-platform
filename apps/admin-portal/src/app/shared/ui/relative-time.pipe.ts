import { Pipe, PipeTransform } from '@angular/core';

const UNITS: ReadonlyArray<[Intl.RelativeTimeFormatUnit, number]> = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
  ['second', 1],
];

const formatter = new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'short' });

/** An ISO date-time with no zone, such as 2026-12-10T20:41:04.488. */
const ZONELESS_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/**
 * device-api sends UTC times without a zone (2026-12-10T20:41:04.488). Browsers read those as
 * local time, which shifts them by the viewer's UTC offset; read them as UTC instead.
 */
export function parseApiTime(value: string | number | Date | null | undefined): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const date =
    typeof value === 'string' && ZONELESS_ISO.test(value.trim())
      ? new Date(value.trim() + 'Z')
      : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Formats a time as "3 min ago" or "in 2 days" relative to `now`. */
export function relativeTime(
  value: string | number | Date | null | undefined,
  now = Date.now(),
): string {
  const date = parseApiTime(value);
  if (!date) return '';
  const time = date.getTime();
  const seconds = Math.round((time - now) / 1000);
  if (Math.abs(seconds) < 10) return 'just now';
  for (const [unit, size] of UNITS) {
    if (Math.abs(seconds) >= size || unit === 'second') {
      return formatter.format(Math.round(seconds / size), unit);
    }
  }
  return '';
}

/**
 * `{{ device.lastSeenAt | relativeTime }}`. The pipe is pure, so the text updates when the
 * value or the page's data changes, not every second; pair it with the exact time in a title.
 */
@Pipe({ name: 'relativeTime' })
export class RelativeTimePipe implements PipeTransform {
  transform(value: string | number | Date | null | undefined, fallback = ''): string {
    return relativeTime(value) || fallback;
  }
}

/** `{{ device.createdAt | utc | date: 'medium' }}`: see {@link parseApiTime}. */
@Pipe({ name: 'utc' })
export class UtcPipe implements PipeTransform {
  transform(value: string | number | Date | null | undefined): Date | null {
    return parseApiTime(value);
  }
}
