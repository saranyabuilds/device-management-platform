import { Pool } from 'pg';

export interface TelemetryRecord {
  id: string;
  deviceId: string;
  timestamp: string;
  battery?: number;
  temperatureCelsius?: number;
  signalStrengthDbm?: number;
  memoryUsagePercent?: number;
  cpuUsagePercent?: number;
  uptimeSeconds?: number;
  firmwareVersion?: string;
  status?: string;
}

/** The numeric metrics kept as hourly aggregates. */
export const ROLLUP_METRICS = [
  'battery',
  'temperatureCelsius',
  'signalStrengthDbm',
  'memoryUsagePercent',
  'cpuUsagePercent',
] as const;
export type RollupMetric = (typeof ROLLUP_METRICS)[number];

/** Minimum, average and maximum of one metric over an hour; null when no reading had it. */
export interface MetricAggregate {
  readonly min: number;
  readonly avg: number;
  readonly max: number;
}

/** One device's readings over one complete hour. */
export interface HourlyTelemetry {
  readonly deviceId: string;
  /** Start of the hour (UTC), ISO 8601. */
  readonly hour: string;
  readonly samples: number;
  readonly metrics: Partial<Record<RollupMetric, MetricAggregate>>;
}

/** What a reading says about the device's connection. */
export type Presence = 'seen' | 'offline' | 'unchanged';

/** The latest known value of every metric of a device, and how long since its last heartbeat. */
export interface DeviceState {
  readonly deviceId: string;
  readonly state: TelemetryRecord;
  /** Milliseconds since the last heartbeat, by the store's clock; null when offline or never. */
  readonly heartbeatAgeMs: number | null;
}

/**
 * Where telemetry lives. The PostgreSQL store is shared by every copy of telemetry-api, so the
 * fleet view is the same whichever copy answers and survives restarts; the memory store is for
 * tests and quick local runs without a database.
 */
export interface TelemetryStore {
  /** Stores the reading and merges it into the device's state; returns the new state. */
  save(record: TelemetryRecord, presence: Presence): Promise<DeviceState>;
  deviceStates(): Promise<DeviceState[]>;
  /** Newest first. */
  history(deviceId: string, limit: number): Promise<TelemetryRecord[]>;
  /** The newest readings across the fleet, newest first. */
  recent(limit: number): Promise<TelemetryRecord[]>;
  deleteOlderThan(days: number): Promise<void>;
  /**
   * Aggregates every complete hour of raw readings into hourly rows. Idempotent: hours already
   * rolled up are recomputed from what is still there, so late readings are counted.
   */
  rollUpHours(): Promise<void>;
  /** A device's hourly aggregates in [from, to), oldest first. */
  hourly(deviceId: string, from: Date, to: Date, limit: number): Promise<HourlyTelemetry[]>;
  deleteHourlyOlderThan(days: number): Promise<void>;
}

/** Hours already rolled up are recomputed this far back, to count readings that arrived late. */
const ROLLUP_LOOKBACK_HOURS = 2;
const COLUMN: Record<RollupMetric, string> = {
  battery: 'battery',
  temperatureCelsius: 'temperature_celsius',
  signalStrengthDbm: 'signal_strength_dbm',
  memoryUsagePercent: 'memory_usage_percent',
  cpuUsagePercent: 'cpu_usage_percent',
};

export class PostgresTelemetryStore implements TelemetryStore {
  constructor(private readonly pool: Pool) {}

  async initialize(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS device_telemetry (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        timestamp TIMESTAMPTZ NOT NULL,
        firmware_version TEXT,
        status TEXT,
        payload JSONB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS device_telemetry_device_timestamp_idx
        ON device_telemetry(device_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS device_telemetry_timestamp_idx
        ON device_telemetry(timestamp DESC);

      CREATE TABLE IF NOT EXISTS device_telemetry_hourly (
        device_id TEXT NOT NULL,
        hour TIMESTAMPTZ NOT NULL,
        samples INTEGER NOT NULL,
        ${ROLLUP_METRICS.map((metric) => {
          const c = COLUMN[metric];
          return `${c}_min DOUBLE PRECISION, ${c}_avg DOUBLE PRECISION, ${c}_max DOUBLE PRECISION,`;
        }).join('\n        ')}
        PRIMARY KEY (device_id, hour)
      );
      CREATE INDEX IF NOT EXISTS device_telemetry_hourly_hour_idx
        ON device_telemetry_hourly(hour);

      CREATE TABLE IF NOT EXISTS device_state (
        device_id TEXT PRIMARY KEY,
        state JSONB NOT NULL,
        last_heartbeat_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }

  async save(record: TelemetryRecord, presence: Presence): Promise<DeviceState> {
    await this.pool.query(
      `INSERT INTO device_telemetry (id, device_id, timestamp, firmware_version, status, payload)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload`,
      [
        record.id,
        record.deviceId,
        record.timestamp,
        record.firmwareVersion ?? null,
        record.status ?? null,
        record,
      ],
    );
    // jsonb || keeps earlier metrics a reading does not carry (a heartbeat has no battery).
    const result = await this.pool.query(
      `INSERT INTO device_state (device_id, state, last_heartbeat_at, updated_at)
       VALUES ($1, $2::jsonb, CASE WHEN $3 = 'seen' THEN NOW() END, NOW())
       ON CONFLICT (device_id) DO UPDATE SET
         state = device_state.state || EXCLUDED.state,
         last_heartbeat_at = CASE $3
           WHEN 'seen' THEN NOW()
           WHEN 'offline' THEN NULL
           ELSE device_state.last_heartbeat_at END,
         updated_at = NOW()
       RETURNING device_id, state,
         EXTRACT(EPOCH FROM (NOW() - last_heartbeat_at)) * 1000 AS heartbeat_age_ms`,
      [record.deviceId, JSON.stringify(definedFields(record)), presence],
    );
    return toDeviceState(result.rows[0]);
  }

  async deviceStates(): Promise<DeviceState[]> {
    const result = await this.pool.query(
      `SELECT device_id, state,
         EXTRACT(EPOCH FROM (NOW() - last_heartbeat_at)) * 1000 AS heartbeat_age_ms
       FROM device_state`,
    );
    return result.rows.map(toDeviceState);
  }

  async history(deviceId: string, limit: number): Promise<TelemetryRecord[]> {
    const result = await this.pool.query(
      `SELECT payload FROM device_telemetry WHERE device_id = $1
       ORDER BY timestamp DESC LIMIT $2`,
      [deviceId, limit],
    );
    return result.rows.map((row) => row.payload as TelemetryRecord);
  }

  async recent(limit: number): Promise<TelemetryRecord[]> {
    const result = await this.pool.query(
      'SELECT payload FROM device_telemetry ORDER BY timestamp DESC LIMIT $1',
      [limit],
    );
    return result.rows.map((row) => row.payload as TelemetryRecord);
  }

  async deleteOlderThan(days: number): Promise<void> {
    await this.pool.query(
      `DELETE FROM device_telemetry WHERE timestamp < NOW() - ($1 * INTERVAL '1 day')`,
      [days],
    );
  }

  async rollUpHours(): Promise<void> {
    const columns = ROLLUP_METRICS.flatMap((metric) =>
      ['min', 'avg', 'max'].map((fn) => `${COLUMN[metric]}_${fn}`),
    );
    const aggregates = ROLLUP_METRICS.flatMap((metric) =>
      ['min', 'avg', 'max'].map((fn) => `${fn}((payload->>'${metric}')::double precision)`),
    );
    // From a little before the newest hour already rolled up (or everything on the first run)
    // up to the start of the current, incomplete hour.
    await this.pool.query(
      `INSERT INTO device_telemetry_hourly (device_id, hour, samples, ${columns.join(', ')})
       SELECT device_id, date_trunc('hour', timestamp), count(*), ${aggregates.join(', ')}
       FROM device_telemetry
       WHERE timestamp >= COALESCE(
           (SELECT max(hour) FROM device_telemetry_hourly) - ($1 * INTERVAL '1 hour'),
           '-infinity'::timestamptz)
         AND timestamp < date_trunc('hour', NOW())
       GROUP BY device_id, date_trunc('hour', timestamp)
       ON CONFLICT (device_id, hour) DO UPDATE SET samples = EXCLUDED.samples,
         ${columns.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}`,
      [ROLLUP_LOOKBACK_HOURS],
    );
  }

  async hourly(deviceId: string, from: Date, to: Date, limit: number): Promise<HourlyTelemetry[]> {
    const result = await this.pool.query(
      `SELECT * FROM device_telemetry_hourly
       WHERE device_id = $1 AND hour >= $2 AND hour < $3
       ORDER BY hour LIMIT $4`,
      [deviceId, from.toISOString(), to.toISOString(), limit],
    );
    return result.rows.map((row: Record<string, unknown>) => ({
      deviceId: row['device_id'] as string,
      hour: (row['hour'] as Date).toISOString(),
      samples: Number(row['samples']),
      metrics: Object.fromEntries(
        ROLLUP_METRICS.filter((metric) => row[`${COLUMN[metric]}_avg`] !== null).map((metric) => [
          metric,
          {
            min: Number(row[`${COLUMN[metric]}_min`]),
            avg: Number(row[`${COLUMN[metric]}_avg`]),
            max: Number(row[`${COLUMN[metric]}_max`]),
          },
        ]),
      ),
    }));
  }

  async deleteHourlyOlderThan(days: number): Promise<void> {
    await this.pool.query(
      `DELETE FROM device_telemetry_hourly WHERE hour < NOW() - ($1 * INTERVAL '1 day')`,
      [days],
    );
  }
}

/** Aggregates readings into hourly rows, the same way the PostgreSQL store does. */
export function rollUp(records: readonly TelemetryRecord[]): HourlyTelemetry[] {
  const groups = new Map<string, TelemetryRecord[]>();
  for (const record of records) {
    const hour = new Date(record.timestamp);
    hour.setUTCMinutes(0, 0, 0);
    const key = `${record.deviceId}|${hour.toISOString()}`;
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  return Array.from(groups, ([key, group]) => {
    const [deviceId, hour] = key.split('|');
    const metrics: Partial<Record<RollupMetric, MetricAggregate>> = {};
    for (const metric of ROLLUP_METRICS) {
      const values = group
        .map((record) => record[metric])
        .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
      if (values.length === 0) continue;
      metrics[metric] = {
        min: Math.min(...values),
        avg: values.reduce((sum, value) => sum + value, 0) / values.length,
        max: Math.max(...values),
      };
    }
    return { deviceId, hour, samples: group.length, metrics };
  }).sort((a, b) => a.hour.localeCompare(b.hour));
}

function toDeviceState(row: {
  device_id: string;
  state: TelemetryRecord;
  heartbeat_age_ms: string | number | null;
}): DeviceState {
  return {
    deviceId: row.device_id,
    state: row.state,
    heartbeatAgeMs: row.heartbeat_age_ms === null ? null : Number(row.heartbeat_age_ms),
  };
}

export class MemoryTelemetryStore implements TelemetryStore {
  private static readonly RECENT_LIMIT = 50;
  private readonly records = new Map<string, TelemetryRecord[]>();
  private readonly latestState = new Map<string, TelemetryRecord>();
  private readonly lastHeartbeatAt = new Map<string, number>();
  /** Newest first, kept as readings arrive so recent() need not sort every record. */
  private readonly newest: TelemetryRecord[] = [];

  constructor(private readonly maxRecordsPerDevice = 1_000) {}

  async save(record: TelemetryRecord, presence: Presence): Promise<DeviceState> {
    const history = this.records.get(record.deviceId) ?? [];
    history.push(record);
    if (history.length > this.maxRecordsPerDevice) history.shift();
    this.records.set(record.deviceId, history);
    this.addToNewest(record);

    const merged = {
      ...this.latestState.get(record.deviceId),
      ...definedFields(record),
    } as TelemetryRecord;
    this.latestState.set(record.deviceId, merged);
    if (presence === 'seen') this.lastHeartbeatAt.set(record.deviceId, Date.now());
    if (presence === 'offline') this.lastHeartbeatAt.delete(record.deviceId);
    return this.stateOf(record.deviceId, merged);
  }

  async deviceStates(): Promise<DeviceState[]> {
    return Array.from(this.latestState, ([deviceId, state]) => this.stateOf(deviceId, state));
  }

  async history(deviceId: string, limit: number): Promise<TelemetryRecord[]> {
    return (this.records.get(deviceId) ?? []).slice(-limit).reverse();
  }

  async recent(limit: number): Promise<TelemetryRecord[]> {
    return this.newest.slice(0, limit);
  }

  async deleteOlderThan(): Promise<void> {
    // Memory is bounded per device already.
  }

  async rollUpHours(): Promise<void> {
    // Computed from the kept readings when asked.
  }

  async hourly(deviceId: string, from: Date, to: Date, limit: number): Promise<HourlyTelemetry[]> {
    const currentHour = new Date();
    currentHour.setUTCMinutes(0, 0, 0);
    return rollUp(this.records.get(deviceId) ?? [])
      .filter((row) => {
        const hour = Date.parse(row.hour);
        return hour >= from.getTime() && hour < to.getTime() && hour < currentHour.getTime();
      })
      .slice(0, limit);
  }

  async deleteHourlyOlderThan(): Promise<void> {
    // Nothing is stored.
  }

  private stateOf(deviceId: string, state: TelemetryRecord): DeviceState {
    const seen = this.lastHeartbeatAt.get(deviceId);
    return { deviceId, state, heartbeatAgeMs: seen === undefined ? null : Date.now() - seen };
  }

  private addToNewest(record: TelemetryRecord): void {
    let index = 0;
    while (index < this.newest.length && this.newest[index].timestamp > record.timestamp) index++;
    if (index >= MemoryTelemetryStore.RECENT_LIMIT) return;
    this.newest.splice(index, 0, record);
    if (this.newest.length > MemoryTelemetryStore.RECENT_LIMIT) this.newest.pop();
  }
}

export function definedFields(record: TelemetryRecord): Partial<TelemetryRecord> {
  return Object.fromEntries(
    Object.entries(record).filter(([, value]) => value !== undefined),
  ) as Partial<TelemetryRecord>;
}
