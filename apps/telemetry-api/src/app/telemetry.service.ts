import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import mqtt, { MqttClient } from 'mqtt';
import { Kafka, Consumer, Producer } from 'kafkajs';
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

const KAFKA_SOURCE = 'telemetry-api';
@Injectable()
export class TelemetryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelemetryService.name);
  private readonly records = new Map<string, TelemetryRecord[]>();
  /** Latest known value of every metric per device (heartbeats carry no battery, etc.). */
  private readonly latestState = new Map<string, TelemetryRecord>();
  /** When the platform last heard a heartbeat from each device (server clock). */
  private readonly lastHeartbeatAt = new Map<string, number>();
  /** A device counts as online if it sent a heartbeat within this window. */
  private readonly onlineWindowMs =
    Number(process.env.TELEMETRY_ONLINE_WINDOW_SECONDS ?? 90) * 1000;
  /** Recent history kept in memory per device; the full history is in Postgres. */
  private readonly maxMemoryRecords = Number(process.env.TELEMETRY_MEMORY_RECORDS ?? 1_000);
  /** The newest readings across the fleet, newest first, kept as they arrive so the summary
   * does not have to sort every stored record. */
  private readonly recent: TelemetryRecord[] = [];
  private static readonly RECENT_LIMIT = 50;
  private readonly retentionDays = Number(process.env.TELEMETRY_RETENTION_DAYS ?? 30);
  private mqttClient: MqttClient | null = null;
  private kafkaProducer: Producer | null = null;
  private kafkaConsumer: Consumer | null = null;
  private pool: Pool | null = null;
  private retentionTimer: NodeJS.Timeout | null = null;

  async onModuleInit(): Promise<void> {
    await this.initializeDatabase();
    await this.initializeMqtt();
    await this.initializeKafka();
    this.retentionTimer = setInterval(() => void this.applyRetention(), 60 * 60 * 1000);
  }

  onModuleDestroy(): void {
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    this.mqttClient?.end(true);
    void this.kafkaConsumer?.disconnect();
    void this.kafkaProducer?.disconnect();
    void this.pool?.end();
  }

  private async initializeDatabase(): Promise<void> {
    const connectionString =
      process.env.TELEMETRY_DATABASE_URL ?? process.env.FIRMWARE_DATABASE_URL;
    if (!connectionString) return;

    this.pool = new Pool({
      connectionString,
      ssl:
        process.env.TELEMETRY_DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
    });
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
    `);
  }

  private async initializeMqtt(): Promise<void> {
    const brokerUrl = process.env.MQTT_BROKER_URL;
    if (!brokerUrl) {
      this.logger.warn('MQTT_BROKER_URL not configured; MQTT ingestion disabled');
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const client = mqtt.connect(brokerUrl, {
        clientId: `telemetry-api-${process.pid}-${Date.now()}`,
        reconnectPeriod: 2000,
        username: process.env.MQTT_USERNAME,
        password: process.env.MQTT_PASSWORD,
      });
      client.once('connect', () => {
        this.mqttClient = client;
        client.subscribe('devices/+/telemetry', { qos: 1 });
        client.subscribe('devices/+/heartbeat', { qos: 1 });
        client.on('message', (topic, message) => {
          void this.ingestMqttTopic(topic, message);
        });
        this.logger.log('Telemetry MQTT subscriptions active');
        resolve();
      });
      client.once('error', reject);
    }).catch((error) => this.logger.error(`Telemetry MQTT connection failed: ${error}`));
  }

  private async ingestMqttTopic(topic: string | Buffer, message: Buffer): Promise<void> {
    const parts = String(topic).split('/');
    if (parts.length < 3) return;
    const deviceId = parts[1];
    const kind = parts[2];

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(message.toString()) as Record<string, unknown>;
    } catch {
      this.logger.warn(`Invalid telemetry payload on ${topic}`);
      return;
    }

    await this.ingest({
      deviceId,
      kind,
      timestamp:
        typeof payload.timestamp === 'string' ? payload.timestamp : new Date().toISOString(),
      payload,
    });
  }

  private async initializeKafka(): Promise<void> {
    const brokers = (process.env.KAFKA_BOOTSTRAP_SERVERS ?? '')
      .split(',')
      .map((broker) => broker.trim())
      .filter(Boolean);
    if (brokers.length === 0) {
      this.logger.warn('KAFKA_BOOTSTRAP_SERVERS not configured; Kafka ingestion disabled');
      return;
    }

    const kafka = new Kafka({ clientId: 'telemetry-api', brokers });
    this.kafkaProducer = kafka.producer();
    this.kafkaConsumer = kafka.consumer({
      groupId: process.env.TELEMETRY_KAFKA_GROUP_ID ?? 'telemetry-api',
    });
    await this.kafkaProducer.connect();
    await this.kafkaConsumer.connect();
    await this.kafkaConsumer.subscribe({
      topic: process.env.TELEMETRY_KAFKA_TOPIC ?? 'device.telemetry',
      fromBeginning: false,
    });
    await this.kafkaConsumer.run({
      eachMessage: async ({ message }) => {
        if (!message.value) return;
        // Records this service published were already ingested when they arrived.
        if (message.headers?.source?.toString() === KAFKA_SOURCE) return;
        try {
          const event = JSON.parse(message.value.toString()) as {
            deviceId: string;
            kind?: string;
            timestamp?: string;
            payload?: Record<string, unknown>;
          } & Record<string, unknown>;
          // Producers send either { deviceId, payload: {...} } or a flat telemetry record.
          await this.ingest(
            {
              deviceId: event.deviceId,
              kind: event.kind,
              timestamp: event.timestamp,
              payload: event.payload ?? event,
            },
            { fromKafka: true },
          );
        } catch (error) {
          this.logger.warn(`Invalid Kafka telemetry message: ${error}`);
        }
      },
    });
  }

  async ingest(
    event: {
      deviceId: string;
      kind?: string;
      timestamp?: string;
      payload: Record<string, unknown>;
    },
    options: { fromKafka?: boolean } = {},
  ): Promise<TelemetryRecord> {
    const record: TelemetryRecord = {
      id: `${event.deviceId}-${event.timestamp ?? Date.now()}`,
      deviceId: event.deviceId,
      timestamp: event.timestamp ?? new Date().toISOString(),
      battery: numberValue(event.payload.battery),
      temperatureCelsius: numberValue(event.payload.temperatureCelsius),
      signalStrengthDbm: numberValue(event.payload.signalStrengthDbm),
      memoryUsagePercent: numberValue(event.payload.memoryUsagePercent),
      cpuUsagePercent: numberValue(event.payload.cpuUsagePercent),
      uptimeSeconds: numberValue(event.payload.uptimeSeconds),
      firmwareVersion: stringValue(event.payload.firmwareVersion),
      status: stringValue(event.payload.status),
    };

    const history = this.records.get(record.deviceId) ?? [];
    history.push(record);
    if (history.length > this.maxMemoryRecords) history.shift();
    this.records.set(record.deviceId, history);
    this.addToRecent(record);

    const previous = this.latestState.get(record.deviceId);
    const merged: TelemetryRecord = { ...previous, ...definedFields(record) } as TelemetryRecord;
    this.latestState.set(record.deviceId, merged);

    if (record.status === 'OFFLINE') {
      this.lastHeartbeatAt.delete(record.deviceId);
    } else if (event.kind === 'heartbeat' || record.status === 'ONLINE') {
      this.lastHeartbeatAt.set(record.deviceId, Date.now());
    }

    if (this.pool) {
      await this.pool.query(
        `
        INSERT INTO device_telemetry (id, device_id, timestamp, firmware_version, status, payload)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload
      `,
        [
          record.id,
          record.deviceId,
          record.timestamp,
          record.firmwareVersion ?? null,
          record.status ?? null,
          record,
        ],
      );
    }

    // Republishing a record that came from Kafka would feed it straight back to this consumer.
    if (this.kafkaProducer && !options.fromKafka) {
      await this.kafkaProducer.send({
        topic: process.env.TELEMETRY_KAFKA_TOPIC ?? 'device.telemetry',
        messages: [
          {
            key: record.deviceId,
            value: JSON.stringify(record),
            headers: { source: KAFKA_SOURCE },
          },
        ],
      });
    }

    return record;
  }

  private addToRecent(record: TelemetryRecord): void {
    let index = 0;
    while (index < this.recent.length && this.recent[index].timestamp > record.timestamp) index++;
    if (index >= TelemetryService.RECENT_LIMIT) return;
    this.recent.splice(index, 0, record);
    if (this.recent.length > TelemetryService.RECENT_LIMIT) this.recent.pop();
  }

  getDeviceHistory(deviceId: string, limit = 100): TelemetryRecord[] {
    return (this.records.get(deviceId) ?? []).slice(-Math.max(1, limit)).reverse();
  }

  getSummary(): {
    onlineDeviceCount: number;
    offlineDeviceCount: number;
    totalDevicesReporting: number;
    firmwareDistribution: Record<string, number>;
    healthAlerts: Array<{ deviceId: string; severity: 'WARNING' | 'CRITICAL'; reason: string }>;
    recentTelemetry: TelemetryRecord[];
  } {
    const latest = this.latestState;
    const now = Date.now();
    let onlineDeviceCount = 0;
    for (const deviceId of latest.keys()) {
      const seen = this.lastHeartbeatAt.get(deviceId);
      if (seen !== undefined && now - seen <= this.onlineWindowMs) onlineDeviceCount += 1;
    }

    const firmwareDistribution: Record<string, number> = {};
    for (const record of latest.values()) {
      const firmware = record.firmwareVersion ?? 'unknown';
      firmwareDistribution[firmware] = (firmwareDistribution[firmware] ?? 0) + 1;
    }

    const healthAlerts: Array<{
      deviceId: string;
      severity: 'WARNING' | 'CRITICAL';
      reason: string;
    }> = [];
    for (const [deviceId, record] of latest) {
      if ((record.battery ?? 100) < 20)
        healthAlerts.push({ deviceId, severity: 'CRITICAL', reason: 'Battery below 20%' });
      else if ((record.battery ?? 100) < 30)
        healthAlerts.push({ deviceId, severity: 'WARNING', reason: 'Battery below 30%' });
      if ((record.temperatureCelsius ?? 0) > 75)
        healthAlerts.push({ deviceId, severity: 'CRITICAL', reason: 'Temperature above 75C' });
      if ((record.cpuUsagePercent ?? 0) > 90)
        healthAlerts.push({ deviceId, severity: 'WARNING', reason: 'CPU usage above 90%' });
      if ((record.memoryUsagePercent ?? 0) > 90)
        healthAlerts.push({ deviceId, severity: 'WARNING', reason: 'Memory usage above 90%' });
    }

    return {
      onlineDeviceCount,
      offlineDeviceCount: latest.size - onlineDeviceCount,
      totalDevicesReporting: latest.size,
      firmwareDistribution,
      healthAlerts,
      recentTelemetry: [...this.recent],
    };
  }

  private async applyRetention(): Promise<void> {
    if (!this.pool) return;
    await this.pool.query(
      `DELETE FROM device_telemetry WHERE timestamp < NOW() - ($1 * INTERVAL '1 day')`,
      [this.retentionDays],
    );
  }
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim()
      ? Number(value)
      : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function definedFields(record: TelemetryRecord): Partial<TelemetryRecord> {
  return Object.fromEntries(
    Object.entries(record).filter(([, value]) => value !== undefined),
  ) as Partial<TelemetryRecord>;
}
