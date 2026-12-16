import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { TelemetryRecord } from './telemetry-store';

export type AlertSeverity = 'WARNING' | 'CRITICAL';
export type AlertStatus = 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED';

/** A condition on a device's latest readings that needs someone's attention. */
export interface AlertRule {
  readonly rule: string;
  readonly severity: AlertSeverity;
  readonly reason: string;
  readonly metric: keyof TelemetryRecord;
  readonly firing: (value: number) => boolean;
}

/** Battery below 20% is critical; between 20% and 30% a warning (the two do not overlap). */
export const ALERT_RULES: readonly AlertRule[] = [
  {
    rule: 'BATTERY_CRITICAL',
    severity: 'CRITICAL',
    reason: 'Battery below 20%',
    metric: 'battery',
    firing: (value) => value < 20,
  },
  {
    rule: 'BATTERY_LOW',
    severity: 'WARNING',
    reason: 'Battery below 30%',
    metric: 'battery',
    firing: (value) => value >= 20 && value < 30,
  },
  {
    rule: 'TEMPERATURE_HIGH',
    severity: 'CRITICAL',
    reason: 'Temperature above 75C',
    metric: 'temperatureCelsius',
    firing: (value) => value > 75,
  },
  {
    rule: 'CPU_HIGH',
    severity: 'WARNING',
    reason: 'CPU usage above 90%',
    metric: 'cpuUsagePercent',
    firing: (value) => value > 90,
  },
  {
    rule: 'MEMORY_HIGH',
    severity: 'WARNING',
    reason: 'Memory usage above 90%',
    metric: 'memoryUsagePercent',
    firing: (value) => value > 90,
  },
];

export interface DeviceAlert {
  readonly id: string;
  readonly deviceId: string;
  readonly rule: string;
  readonly severity: AlertSeverity;
  readonly reason: string;
  /** The reading that opened the alert. */
  readonly value: number | null;
  readonly status: AlertStatus;
  readonly openedAt: string;
  readonly acknowledgedAt: string | null;
  readonly acknowledgedBy: string | null;
  readonly resolvedAt: string | null;
  /** A user's email, or "system" when the readings returned to normal. */
  readonly resolvedBy: string | null;
  readonly note: string | null;
}

export interface AlertQuery {
  /** "active" (open or acknowledged, the default), a single status, or "all". */
  readonly status?: string;
  readonly deviceId?: string;
  readonly limit?: number;
}

export interface AlertStore {
  /** Open or acknowledged alerts of one device. */
  activeFor(deviceId: string): Promise<DeviceAlert[]>;
  /** Stores a new alert unless one for that device and rule is still active; true if stored. */
  open(alert: DeviceAlert): Promise<boolean>;
  /** Resolves these rules' active alerts of the device; returns those it resolved. */
  resolveRules(deviceId: string, rules: string[], by: string): Promise<DeviceAlert[]>;
  acknowledge(id: string, by: string, note: string | null): Promise<DeviceAlert | null>;
  resolve(id: string, by: string, note: string | null): Promise<DeviceAlert | null>;
  find(id: string): Promise<DeviceAlert | null>;
  list(query: AlertQuery): Promise<DeviceAlert[]>;
  deleteResolvedOlderThan(days: number): Promise<void>;
}

const MAX_LIST = 500;

export class PostgresAlertStore implements AlertStore {
  constructor(private readonly pool: Pool) {}

  async initialize(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS device_alerts (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        rule TEXT NOT NULL,
        severity TEXT NOT NULL,
        reason TEXT NOT NULL,
        value DOUBLE PRECISION,
        status TEXT NOT NULL,
        opened_at TIMESTAMPTZ NOT NULL,
        acknowledged_at TIMESTAMPTZ,
        acknowledged_by TEXT,
        resolved_at TIMESTAMPTZ,
        resolved_by TEXT,
        note TEXT
      );
      -- At most one active alert per device and rule, whichever copy of telemetry-api opens it.
      CREATE UNIQUE INDEX IF NOT EXISTS device_alerts_active_idx
        ON device_alerts (device_id, rule) WHERE status <> 'RESOLVED';
      CREATE INDEX IF NOT EXISTS device_alerts_opened_idx ON device_alerts (opened_at DESC);
    `);
  }

  async activeFor(deviceId: string): Promise<DeviceAlert[]> {
    const result = await this.pool.query(
      `SELECT * FROM device_alerts WHERE device_id = $1 AND status <> 'RESOLVED'`,
      [deviceId],
    );
    return result.rows.map(toAlert);
  }

  async open(alert: DeviceAlert): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO device_alerts (id, device_id, rule, severity, reason, value, status, opened_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'OPEN', $7)
       ON CONFLICT (device_id, rule) WHERE status <> 'RESOLVED' DO NOTHING`,
      [
        alert.id,
        alert.deviceId,
        alert.rule,
        alert.severity,
        alert.reason,
        alert.value,
        alert.openedAt,
      ],
    );
    return result.rowCount === 1;
  }

  async resolveRules(deviceId: string, rules: string[], by: string): Promise<DeviceAlert[]> {
    if (rules.length === 0) return [];
    const result = await this.pool.query(
      `UPDATE device_alerts SET status = 'RESOLVED', resolved_at = NOW(), resolved_by = $3
       WHERE device_id = $1 AND rule = ANY($2) AND status <> 'RESOLVED' RETURNING *`,
      [deviceId, rules, by],
    );
    return result.rows.map(toAlert);
  }

  async acknowledge(id: string, by: string, note: string | null): Promise<DeviceAlert | null> {
    const result = await this.pool.query(
      `UPDATE device_alerts SET status = 'ACKNOWLEDGED', acknowledged_at = NOW(),
         acknowledged_by = $2, note = COALESCE($3, note)
       WHERE id = $1 AND status = 'OPEN' RETURNING *`,
      [id, by, note],
    );
    return result.rows[0] ? toAlert(result.rows[0]) : null;
  }

  async resolve(id: string, by: string, note: string | null): Promise<DeviceAlert | null> {
    const result = await this.pool.query(
      `UPDATE device_alerts SET status = 'RESOLVED', resolved_at = NOW(), resolved_by = $2,
         note = COALESCE($3, note)
       WHERE id = $1 AND status <> 'RESOLVED' RETURNING *`,
      [id, by, note],
    );
    return result.rows[0] ? toAlert(result.rows[0]) : null;
  }

  async find(id: string): Promise<DeviceAlert | null> {
    const result = await this.pool.query('SELECT * FROM device_alerts WHERE id = $1', [id]);
    return result.rows[0] ? toAlert(result.rows[0]) : null;
  }

  async list(query: AlertQuery): Promise<DeviceAlert[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    const status = (query.status ?? 'active').toUpperCase();
    if (status === 'ACTIVE') conditions.push(`status <> 'RESOLVED'`);
    else if (status !== 'ALL') {
      values.push(status);
      conditions.push(`status = $${values.length}`);
    }
    if (query.deviceId) {
      values.push(query.deviceId);
      conditions.push(`device_id = $${values.length}`);
    }
    values.push(clampLimit(query.limit));
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await this.pool.query(
      `SELECT * FROM device_alerts ${where}
       ORDER BY CASE severity WHEN 'CRITICAL' THEN 0 ELSE 1 END, opened_at DESC
       LIMIT $${values.length}`,
      values,
    );
    return result.rows.map(toAlert);
  }

  async deleteResolvedOlderThan(days: number): Promise<void> {
    await this.pool.query(
      `DELETE FROM device_alerts WHERE status = 'RESOLVED'
         AND resolved_at < NOW() - ($1 * INTERVAL '1 day')`,
      [days],
    );
  }
}

function toAlert(row: Record<string, unknown>): DeviceAlert {
  const time = (value: unknown) => (value ? new Date(value as string).toISOString() : null);
  return {
    id: String(row.id),
    deviceId: String(row.device_id),
    rule: String(row.rule),
    severity: row.severity as AlertSeverity,
    reason: String(row.reason),
    value: row.value === null || row.value === undefined ? null : Number(row.value),
    status: row.status as AlertStatus,
    openedAt: time(row.opened_at) as string,
    acknowledgedAt: time(row.acknowledged_at),
    acknowledgedBy: (row.acknowledged_by as string | null) ?? null,
    resolvedAt: time(row.resolved_at),
    resolvedBy: (row.resolved_by as string | null) ?? null,
    note: (row.note as string | null) ?? null,
  };
}

export class MemoryAlertStore implements AlertStore {
  private readonly alerts = new Map<string, DeviceAlert>();

  async activeFor(deviceId: string): Promise<DeviceAlert[]> {
    return [...this.alerts.values()].filter(
      (alert) => alert.deviceId === deviceId && alert.status !== 'RESOLVED',
    );
  }

  async open(alert: DeviceAlert): Promise<boolean> {
    const active = await this.activeFor(alert.deviceId);
    if (active.some((existing) => existing.rule === alert.rule)) return false;
    this.alerts.set(alert.id, alert);
    return true;
  }

  async resolveRules(deviceId: string, rules: string[], by: string): Promise<DeviceAlert[]> {
    const resolved: DeviceAlert[] = [];
    for (const alert of await this.activeFor(deviceId)) {
      if (!rules.includes(alert.rule)) continue;
      const updated = this.update(alert.id, {
        status: 'RESOLVED',
        resolvedAt: new Date().toISOString(),
        resolvedBy: by,
      });
      if (updated) resolved.push(updated);
    }
    return resolved;
  }

  async acknowledge(id: string, by: string, note: string | null): Promise<DeviceAlert | null> {
    if (this.alerts.get(id)?.status !== 'OPEN') return null;
    return this.update(id, {
      status: 'ACKNOWLEDGED',
      acknowledgedAt: new Date().toISOString(),
      acknowledgedBy: by,
      ...(note ? { note } : {}),
    });
  }

  async resolve(id: string, by: string, note: string | null): Promise<DeviceAlert | null> {
    const alert = this.alerts.get(id);
    if (!alert || alert.status === 'RESOLVED') return null;
    return this.update(id, {
      status: 'RESOLVED',
      resolvedAt: new Date().toISOString(),
      resolvedBy: by,
      ...(note ? { note } : {}),
    });
  }

  async find(id: string): Promise<DeviceAlert | null> {
    return this.alerts.get(id) ?? null;
  }

  async list(query: AlertQuery): Promise<DeviceAlert[]> {
    const status = (query.status ?? 'active').toUpperCase();
    return [...this.alerts.values()]
      .filter((alert) =>
        status === 'ACTIVE'
          ? alert.status !== 'RESOLVED'
          : status === 'ALL' || alert.status === status,
      )
      .filter((alert) => !query.deviceId || alert.deviceId === query.deviceId)
      .sort(
        (left, right) =>
          severityRank(left.severity) - severityRank(right.severity) ||
          right.openedAt.localeCompare(left.openedAt),
      )
      .slice(0, clampLimit(query.limit));
  }

  async deleteResolvedOlderThan(): Promise<void> {
    // Kept for the life of the process.
  }

  private update(id: string, changes: Partial<DeviceAlert>): DeviceAlert | null {
    const alert = this.alerts.get(id);
    if (!alert) return null;
    const updated = { ...alert, ...changes };
    this.alerts.set(id, updated);
    return updated;
  }
}

const severityRank = (severity: AlertSeverity) => (severity === 'CRITICAL' ? 0 : 1);
const clampLimit = (limit?: number) =>
  Math.min(MAX_LIST, Math.max(1, Math.floor(Number(limit) || 100)));

/** Sends alert changes to a chat or incident tool (any service accepting a JSON POST). */
export class AlertNotifier {
  private readonly logger = new Logger(AlertNotifier.name);

  constructor(
    private readonly webhookUrl = process.env.ALERT_WEBHOOK_URL ?? '',
    private readonly portalUrl = process.env.ALERT_PORTAL_URL ?? '',
  ) {}

  /**
   * Posts { text, event, alert }. "text" suits Slack and Google Chat incoming webhooks as is.
   * A failure is logged, not thrown: the alert is stored either way.
   */
  async notify(event: 'opened' | 'resolved', alert: DeviceAlert): Promise<void> {
    if (!this.webhookUrl) return;
    const link = this.portalUrl ? ` ${this.portalUrl.replace(/\/$/, '')}/alerts` : '';
    const text =
      event === 'opened'
        ? `${alert.severity}: ${alert.deviceId} - ${alert.reason}${link}`
        : `Resolved: ${alert.deviceId} - ${alert.reason} (by ${alert.resolvedBy ?? 'system'})${link}`;
    try {
      const response = await fetch(this.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, event, alert }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        this.logger.warn(`Alert webhook answered ${response.status} for alert ${alert.id}`);
      }
    } catch (error) {
      this.logger.warn(`Alert webhook failed for alert ${alert.id}: ${(error as Error).message}`);
    }
  }
}

/**
 * Opens an alert when a device's readings cross a threshold and resolves it when they return to
 * normal; people acknowledge alerts (someone is on it) or resolve them by hand. Opening and
 * resolving are announced through the notifier.
 */
export class AlertService {
  constructor(
    private readonly store: AlertStore,
    private readonly notifier: AlertNotifier,
  ) {}

  /** Rules firing for these readings. */
  static firing(state: TelemetryRecord): Array<AlertRule & { value: number }> {
    return ALERT_RULES.flatMap((rule) => {
      const value = state[rule.metric];
      return typeof value === 'number' && Number.isFinite(value) && rule.firing(value)
        ? [{ ...rule, value }]
        : [];
    });
  }

  async evaluate(deviceId: string, state: TelemetryRecord): Promise<void> {
    const firing = AlertService.firing(state);
    const active = await this.store.activeFor(deviceId);
    const activeRules = new Set(active.map((alert) => alert.rule));
    const firingRules = new Set(firing.map((rule) => rule.rule));

    for (const rule of firing) {
      if (activeRules.has(rule.rule)) continue;
      const alert: DeviceAlert = {
        id: randomUUID(),
        deviceId,
        rule: rule.rule,
        severity: rule.severity,
        reason: rule.reason,
        value: rule.value,
        status: 'OPEN',
        openedAt: new Date().toISOString(),
        acknowledgedAt: null,
        acknowledgedBy: null,
        resolvedAt: null,
        resolvedBy: null,
        note: null,
      };
      if (await this.store.open(alert)) void this.notifier.notify('opened', alert);
    }

    const recovered = [...activeRules].filter((rule) => !firingRules.has(rule));
    for (const alert of await this.store.resolveRules(deviceId, recovered, 'system')) {
      void this.notifier.notify('resolved', alert);
    }
  }

  list(query: AlertQuery): Promise<DeviceAlert[]> {
    return this.store.list(query);
  }

  /** null when there is no such alert; the alert unchanged when it was not open. */
  async acknowledge(id: string, by: string, note: string | null): Promise<DeviceAlert | null> {
    return (await this.store.acknowledge(id, by, note)) ?? this.store.find(id);
  }

  /** null when there is no such alert; the alert unchanged when it was already resolved. */
  async resolve(id: string, by: string, note: string | null): Promise<DeviceAlert | null> {
    const resolved = await this.store.resolve(id, by, note);
    if (resolved) void this.notifier.notify('resolved', resolved);
    return resolved ?? this.store.find(id);
  }

  deleteResolvedOlderThan(days: number): Promise<void> {
    return this.store.deleteResolvedOlderThan(days);
  }
}
