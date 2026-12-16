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
}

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
