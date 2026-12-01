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

@Injectable()
export class TelemetryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelemetryService.name);
  private readonly records = new Map<string, TelemetryRecord[]>();
  private readonly onlineDevices = new Map<string, TelemetryRecord>();
  private readonly maxMemoryRecords = Number(process.env.TELEMETRY_MEMORY_RECORDS ?? 50_000);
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
        try {
          const event = JSON.parse(message.value.toString()) as {
            deviceId: string;
            kind?: string;
            timestamp?: string;
            payload?: Record<string, unknown>;
          };
          await this.ingest({
            deviceId: event.deviceId,
            kind: event.kind,
            timestamp: event.timestamp,
            payload: event.payload ?? {},
          });
        } catch (error) {
          this.logger.warn(`Invalid Kafka telemetry message: ${error}`);
        }
      },
    });
  }

  async ingest(event: {
    deviceId: string;
    kind?: string;
    timestamp?: string;
    payload: Record<string, unknown>;
  }): Promise<TelemetryRecord> {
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

    if (event.kind === 'heartbeat' || record.status === 'ONLINE') {
      this.onlineDevices.set(record.deviceId, record);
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

    if (this.kafkaProducer) {
      await this.kafkaProducer.send({
        topic: process.env.TELEMETRY_KAFKA_TOPIC ?? 'device.telemetry',
        messages: [{ key: record.deviceId, value: JSON.stringify(record) }],
      });
    }

    return record;
  }

  getDeviceHistory(deviceId: string, limit = 100): TelemetryRecord[] {
    return (this.records.get(deviceId) ?? []).slice(-Math.max(1, limit)).reverse();
  }

  getSummary(): {
    onlineDeviceCount: number;
    totalDevicesReporting: number;
    firmwareDistribution: Record<string, number>;
    healthAlerts: Array<{ deviceId: string; severity: 'WARNING' | 'CRITICAL'; reason: string }>;
    recentTelemetry: TelemetryRecord[];
  } {
    const all = Array.from(this.records.values()).flat();
    const latest = new Map<string, TelemetryRecord>();
    for (const record of all) latest.set(record.deviceId, record);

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
      onlineDeviceCount: this.onlineDevices.size,
      totalDevicesReporting: latest.size,
      firmwareDistribution,
      healthAlerts,
      recentTelemetry: all.sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 50),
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
