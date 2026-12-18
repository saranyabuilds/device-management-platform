import {
  BadRequestException,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import mqtt, { MqttClient } from 'mqtt';
import { Kafka, Consumer, Producer } from 'kafkajs';
import { Pool } from 'pg';
import {
  AlertNotifier,
  AlertQuery,
  AlertService,
  DeviceAlert,
  MemoryAlertStore,
  PostgresAlertStore,
} from './alerts';
import {
  HourlyTelemetry,
  MemoryTelemetryStore,
  PostgresTelemetryStore,
  Presence,
  TelemetryRecord,
  TelemetryStore,
} from './telemetry-store';
import { countFleetFrom, telemetryMessages } from './telemetry-metrics';
import { LiveEvent, LiveFeed } from '@device-management-platform/shared-utils';
import { Observable } from 'rxjs';

export type { TelemetryRecord } from './telemetry-store';

const KAFKA_SOURCE = 'telemetry-api';
const KAFKA_RETRY_MS = 15_000;
const RECENT_LIMIT = 50;
/** About three months of hours for one device. */
const MAX_HOURLY_ROWS = 2_200;

/** An active alert as the fleet summary lists it. */
export interface HealthAlert {
  readonly id: string;
  readonly deviceId: string;
  readonly severity: DeviceAlert['severity'];
  readonly reason: string;
  readonly status: DeviceAlert['status'];
  readonly openedAt: string;
}

/**
 * The fleet view: ingests heartbeats and readings (MQTT, Kafka, HTTP), keeps each device's
 * latest state and history, and opens and resolves health alerts. With TELEMETRY_DATABASE_URL
 * everything is in PostgreSQL, so any number of copies can run behind the load balancer and a
 * restart loses nothing; without it, state is kept in memory (tests, quick local runs).
 */
@Injectable()
export class TelemetryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelemetryService.name);
  /** A device counts as online if it sent a heartbeat within this window. */
  private readonly onlineWindowMs =
    Number(process.env.TELEMETRY_ONLINE_WINDOW_SECONDS ?? 90) * 1000;
  /** Raw readings are kept this long; hourly aggregates of them much longer. */
  private readonly retentionDays = Number(process.env.TELEMETRY_RETENTION_DAYS ?? 7);
  private readonly hourlyRetentionDays = Number(process.env.TELEMETRY_HOURLY_RETENTION_DAYS ?? 365);
  private readonly alertRetentionDays = Number(process.env.ALERT_RETENTION_DAYS ?? 90);
  private store: TelemetryStore = new MemoryTelemetryStore(
    Number(process.env.TELEMETRY_MEMORY_RECORDS ?? 1_000),
  );
  private alerts = new AlertService(new MemoryAlertStore(), new AlertNotifier());
  private mqttClient: MqttClient | null = null;
  private kafkaProducer: Producer | null = null;
  private kafkaConsumer: Consumer | null = null;
  private kafkaRetryTimer: NodeJS.Timeout | null = null;
  private destroyed = false;
  private pool: Pool | null = null;
  private retentionTimer: NodeJS.Timeout | null = null;
  /** The fleet summary pushed to open dashboards when it changes. */
  private readonly summaryFeed = new LiveFeed(() => this.getSummary(), {
    intervalMs: Number(process.env.LIVE_UPDATE_INTERVAL_MS ?? 2_000),
  });

  async onModuleInit(): Promise<void> {
    countFleetFrom(async () => {
      const summary = await this.getSummary();
      const alertsBySeverity: Record<string, number> = {};
      for (const alert of summary.healthAlerts) {
        alertsBySeverity[alert.severity] = (alertsBySeverity[alert.severity] ?? 0) + 1;
      }
      return {
        online: summary.onlineDeviceCount,
        offline: summary.offlineDeviceCount,
        alertsBySeverity,
      };
    });
    await this.initializeDatabase();
    await this.initializeMqtt();
    // Kafka only shares events with other consumers: start without it and keep trying.
    void this.startKafka();
    void this.applyRetention();
    this.retentionTimer = setInterval(() => void this.applyRetention(), 60 * 60 * 1000);
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    if (this.kafkaRetryTimer) clearTimeout(this.kafkaRetryTimer);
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
    const store = new PostgresTelemetryStore(this.pool);
    const alertStore = new PostgresAlertStore(this.pool);
    await store.initialize();
    await alertStore.initialize();
    this.store = store;
    this.alerts = new AlertService(alertStore, new AlertNotifier());
    this.logger.log('Telemetry state and alerts are kept in PostgreSQL');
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
        // Shared subscriptions: with several copies of telemetry-api, the broker hands each
        // message to one of them. MQTT_SHARED_GROUP= (empty) subscribes plainly.
        const group = process.env.MQTT_SHARED_GROUP ?? 'telemetry-api';
        for (const topic of ['devices/+/telemetry', 'devices/+/heartbeat']) {
          client.subscribe(
            group ? `$share/${group}/${topic}` : topic,
            { qos: 1 },
            (error, granted) => {
              // The broker refuses a subscription (for example by its access rules) with QoS 128.
              if (error || granted?.some((grant) => grant.qos === 128))
                this.logger.error(
                  `Failed to subscribe to ${topic}: ${error?.message ?? 'refused by the broker'}`,
                );
            },
          );
        }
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

    await this.ingest(
      {
        deviceId,
        kind,
        timestamp:
          typeof payload.timestamp === 'string' ? payload.timestamp : new Date().toISOString(),
        payload,
      },
      { source: 'mqtt' },
    );
  }

  private async startKafka(): Promise<void> {
    try {
      await this.initializeKafka();
    } catch (error) {
      if (this.destroyed) return;
      this.logger.warn(
        `Kafka not available, retrying in ${KAFKA_RETRY_MS / 1000} s: ${(error as Error).message}`,
      );
      this.kafkaRetryTimer = setTimeout(() => void this.startKafka(), KAFKA_RETRY_MS);
    }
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

    const topic = process.env.TELEMETRY_KAFKA_TOPIC ?? 'device.telemetry';
    const kafka = new Kafka({ clientId: 'telemetry-api', brokers });
    const producer = kafka.producer();
    const consumer = kafka.consumer({
      groupId: process.env.TELEMETRY_KAFKA_GROUP_ID ?? 'telemetry-api',
    });
    try {
      // On a new cluster the topic does not exist yet, and subscribing to it would fail.
      const admin = kafka.admin();
      await admin.connect();
      try {
        if (!(await admin.listTopics()).includes(topic)) {
          await admin.createTopics({ topics: [{ topic }], waitForLeaders: true });
        }
      } finally {
        await admin.disconnect();
      }
      await producer.connect();
      await consumer.connect();
      await consumer.subscribe({ topic, fromBeginning: false });
    } catch (error) {
      await Promise.allSettled([producer.disconnect(), consumer.disconnect()]);
      throw error;
    }
    this.kafkaProducer = producer;
    this.kafkaConsumer = consumer;
    this.logger.log(`Kafka connected; sharing telemetry on ${topic}`);
    await consumer.run({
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
    options: { fromKafka?: boolean; source?: 'mqtt' | 'http' } = {},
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

    const presence: Presence =
      record.status === 'OFFLINE'
        ? 'offline'
        : event.kind === 'heartbeat' || record.status === 'ONLINE'
          ? 'seen'
          : 'unchanged';
    const state = await this.store.save(record, presence);
    telemetryMessages.inc({
      kind: event.kind ?? 'telemetry',
      source: options.fromKafka ? 'kafka' : (options.source ?? 'http'),
    });
    await this.alerts
      .evaluate(record.deviceId, state.state)
      .catch((error: Error) =>
        this.logger.warn(`Alert check failed for ${record.deviceId}: ${error.message}`),
      );

    // Republishing a record that came from Kafka would feed it straight back to this consumer.
    // The record is already stored; a Kafka outage must not lose it or fail the request.
    if (this.kafkaProducer && !options.fromKafka) {
      await this.kafkaProducer
        .send({
          topic: process.env.TELEMETRY_KAFKA_TOPIC ?? 'device.telemetry',
          messages: [
            {
              key: record.deviceId,
              value: JSON.stringify(record),
              headers: { source: KAFKA_SOURCE },
            },
          ],
        })
        .catch((error: Error) =>
          this.logger.warn(`Could not share telemetry on Kafka: ${error.message}`),
        );
    }

    return record;
  }

  async getDeviceHistory(deviceId: string, limit = 100): Promise<TelemetryRecord[]> {
    const bounded = Math.min(1_000, Math.max(1, Math.floor(Number(limit) || 100)));
    return this.store.history(deviceId, bounded);
  }

  async getSummary(): Promise<{
    onlineDeviceCount: number;
    offlineDeviceCount: number;
    totalDevicesReporting: number;
    firmwareDistribution: Record<string, number>;
    healthAlerts: HealthAlert[];
    recentTelemetry: TelemetryRecord[];
  }> {
    const [states, active, recentTelemetry] = await Promise.all([
      this.store.deviceStates(),
      this.alerts.list({ status: 'active', limit: 500 }),
      this.store.recent(RECENT_LIMIT),
    ]);

    let onlineDeviceCount = 0;
    const firmwareDistribution: Record<string, number> = {};
    for (const { state, heartbeatAgeMs } of states) {
      if (heartbeatAgeMs !== null && heartbeatAgeMs <= this.onlineWindowMs) onlineDeviceCount += 1;
      const firmware = state.firmwareVersion ?? 'unknown';
      firmwareDistribution[firmware] = (firmwareDistribution[firmware] ?? 0) + 1;
    }

    return {
      onlineDeviceCount,
      offlineDeviceCount: states.length - onlineDeviceCount,
      totalDevicesReporting: states.length,
      firmwareDistribution,
      healthAlerts: active.map(({ id, deviceId, severity, reason, status, openedAt }) => ({
        id,
        deviceId,
        severity,
        reason,
        status,
        openedAt,
      })),
      recentTelemetry,
    };
  }

  /** Server-sent events: the fleet summary, each time it changes. */
  summaryStream(): Observable<LiveEvent> {
    return this.summaryFeed.stream();
  }

  /** Hourly aggregates of a device's readings, by default for the last 7 days. */
  getDeviceHourly(deviceId: string, from?: string, to?: string): Promise<HourlyTelemetry[]> {
    const end = parseTime(to) ?? new Date();
    const start = parseTime(from) ?? new Date(end.getTime() - 7 * 24 * 3_600_000);
    return this.store.hourly(deviceId, start, end, MAX_HOURLY_ROWS);
  }

  listAlerts(query: AlertQuery): Promise<DeviceAlert[]> {
    return this.alerts.list(query);
  }

  acknowledgeAlert(id: string, by: string, note: string | null): Promise<DeviceAlert | null> {
    return this.alerts.acknowledge(id, by, note);
  }

  resolveAlert(id: string, by: string, note: string | null): Promise<DeviceAlert | null> {
    return this.alerts.resolve(id, by, note);
  }

  private async applyRetention(): Promise<void> {
    try {
      // Roll up first: raw readings are deleted only once their hours are aggregated.
      await this.store.rollUpHours();
      await this.store.deleteOlderThan(this.retentionDays);
      await this.store.deleteHourlyOlderThan(this.hourlyRetentionDays);
      await this.alerts.deleteResolvedOlderThan(this.alertRetentionDays);
    } catch (error) {
      this.logger.warn(`Retention cleanup failed: ${(error as Error).message}`);
    }
  }
}

function parseTime(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) throw new BadRequestException(`Not a date: ${value}`);
  return time;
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
