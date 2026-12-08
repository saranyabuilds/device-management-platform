/**
 * Live telemetry for virtual devices: plausible readings that drift over time, plus faults an
 * operator can switch on during a demo (low battery, overheating, CPU spike, going offline).
 */
export type DeviceFault = 'battery' | 'temperature' | 'cpu' | 'offline';

export const DEVICE_FAULTS: Record<DeviceFault, string> = {
  battery: 'battery drops to 12% (CRITICAL alert)',
  temperature: 'temperature rises to 82°C (CRITICAL alert)',
  cpu: 'CPU usage jumps to 96% (WARNING alert)',
  offline: 'device stops sending heartbeats (goes offline)',
};

export interface DeviceMetrics {
  battery: number;
  temperatureCelsius: number;
  signalStrengthDbm: number;
  memoryUsagePercent: number;
  cpuUsagePercent: number;
  uptimeSeconds: number;
}

type Random = () => number;

const round1 = (value: number) => Math.round(value * 10) / 10;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function initialMetrics(random: Random = Math.random): DeviceMetrics {
  return {
    battery: Math.round(55 + random() * 45),
    temperatureCelsius: round1(32 + random() * 10),
    signalStrengthDbm: Math.round(-50 - random() * 30),
    memoryUsagePercent: Math.round(30 + random() * 25),
    cpuUsagePercent: Math.round(8 + random() * 25),
    uptimeSeconds: Math.round(random() * 86_400),
  };
}

/**
 * Advance a device's readings by one interval. `busy` (installing firmware) raises CPU and
 * temperature. Active faults override the affected readings.
 */
export function nextMetrics(
  current: DeviceMetrics,
  elapsedSeconds: number,
  options: { busy?: boolean; faults?: ReadonlySet<DeviceFault> } = {},
  random: Random = Math.random,
): DeviceMetrics {
  const jitter = (spread: number) => (random() - 0.5) * 2 * spread;
  const busy = options.busy ?? false;
  const faults = options.faults ?? new Set<DeviceFault>();

  const next: DeviceMetrics = {
    battery: round1(clamp(current.battery - 0.02 * elapsedSeconds * (busy ? 3 : 1), 20, 100)),
    temperatureCelsius: round1(
      clamp(current.temperatureCelsius + jitter(0.6) + (busy ? 0.8 : -0.2), 28, 55),
    ),
    signalStrengthDbm: Math.round(clamp(current.signalStrengthDbm + jitter(2), -95, -40)),
    memoryUsagePercent: Math.round(clamp(current.memoryUsagePercent + jitter(2), 25, 70)),
    cpuUsagePercent: Math.round(clamp(busy ? 60 + random() * 20 : 8 + random() * 25, 1, 100)),
    uptimeSeconds: current.uptimeSeconds + Math.round(elapsedSeconds),
  };

  if (faults.has('battery')) next.battery = 12;
  if (faults.has('temperature')) next.temperatureCelsius = 82;
  if (faults.has('cpu')) next.cpuUsagePercent = 96;
  return next;
}

/** Readings after a fault is cleared: back to a healthy range. */
export function recoveredMetrics(
  current: DeviceMetrics,
  random: Random = Math.random,
): DeviceMetrics {
  const healthy = initialMetrics(random);
  return {
    ...current,
    battery: Math.max(current.battery, healthy.battery),
    temperatureCelsius: healthy.temperatureCelsius,
    cpuUsagePercent: healthy.cpuUsagePercent,
  };
}
