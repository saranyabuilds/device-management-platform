/** Milliseconds in a duration such as 250ms, 5s, 2m or 1h (a bare number is milliseconds). */
export function parseDuration(value: string): number {
  const match = value.match(/^(\d+)(ms|s|m|h)?$/);
  if (!match) {
    throw new Error(`Invalid duration: ${value}`);
  }

  const amount = Number(match[1]);
  const unit = match[2] ?? 'ms';
  const multiplier = unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : unit === 's' ? 1000 : 1;
  return amount * multiplier;
}
