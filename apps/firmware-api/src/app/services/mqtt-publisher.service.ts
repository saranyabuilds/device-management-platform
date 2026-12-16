import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import mqtt, { MqttClient } from 'mqtt';
import { otaCommandsPublished } from './ota-metrics';

/**
 * MQTT Publisher Service
 * Handles publishing OTA update commands to device topics.
 * Currently implements HTTP-based notification fallback for demo purposes.
 * Can be extended to use actual MQTT client (e.g., mqtt.js, node-red-mqtt)
 */
@Injectable()
export class MqttPublisherService implements OnModuleDestroy {
  private readonly logger = new Logger(MqttPublisherService.name);
  private readonly brokerUrl = process.env.MQTT_BROKER_URL || 'mqtt://mosquitto:1883';
  private readonly notificationServiceUrl =
    process.env.NOTIFICATION_SERVICE_URL || 'http://notification-service:3004';
  private client: MqttClient | null = null;
  private connectionPromise: Promise<MqttClient> | null = null;
  private acknowledgementCallback:
    | ((
        campaignId: string,
        deviceId: string,
        payload: Record<string, unknown>,
      ) => Promise<void> | void)
    | null = null;

  private async getClient(): Promise<MqttClient> {
    if (this.client?.connected) return this.client;
    if (this.connectionPromise) return this.connectionPromise;

    this.connectionPromise = new Promise<MqttClient>((resolve, reject) => {
      const client = mqtt.connect(this.brokerUrl, {
        clientId: `firmware-api-${process.pid}-${Date.now()}`,
        clean: true,
        reconnectPeriod: 2000,
        connectTimeout: 10_000,
        username: process.env.MQTT_USERNAME,
        password: process.env.MQTT_PASSWORD,
      });

      client.once('connect', () => {
        this.client = client;
        // A shared subscription: with several copies of firmware-api, the broker hands each
        // acknowledgement to one of them. MQTT_SHARED_GROUP= (empty) subscribes plainly.
        const group = process.env.MQTT_SHARED_GROUP ?? 'firmware-api';
        const topic = 'campaigns/+/devices/+/ack';
        client.subscribe(
          group ? `$share/${group}/${topic}` : topic,
          { qos: 1 },
          (error, granted) => {
            // The broker refuses a subscription (for example by its access rules) with QoS 128.
            if (error || granted?.some((grant) => grant.qos === 128))
              this.logger.error(
                `Failed to subscribe to OTA acknowledgements: ${error?.message ?? 'refused by the broker'}`,
              );
            else this.logger.log('Subscribed to OTA acknowledgement topic');
          },
        );
        client.on('message', (topic, message) => {
          void this.handleAcknowledgementMessage(topic, message);
        });
        this.logger.log(`Connected to MQTT broker ${this.brokerUrl}`);
        resolve(client);
      });
      client.once('error', (error) => {
        this.logger.error(`MQTT connection error: ${error.message}`);
        reject(error);
      });
    });

    try {
      return await this.connectionPromise;
    } finally {
      this.connectionPromise = null;
    }
  }

  async publishCommand(
    topic: string,
    payload: Record<string, unknown>,
    retryCount = 3,
  ): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= retryCount; attempt += 1) {
      try {
        const client = await this.getClient();
        const message = JSON.stringify({
          ...payload,
          publishedAt: new Date().toISOString(),
          deliveryAttempt: attempt,
        });
        await new Promise<void>((resolve, reject) => {
          client.publish(topic, message, { qos: 1, retain: false }, (error) =>
            error ? reject(error) : resolve(),
          );
        });
        otaCommandsPublished.inc({ kind: payload.rollback === true ? 'rollback' : 'update' });
        return;
      } catch (error) {
        lastError = error;
        this.logger.warn(
          `OTA MQTT publish attempt ${attempt}/${retryCount} failed for ${topic}: ${error}`,
        );
        if (attempt < retryCount)
          await new Promise((resolve) => setTimeout(resolve, attempt * 500));
      }
    }

    const deadLetterTopic = `ota/dead-letter/${topic.replace(/\//g, '.')}`;
    try {
      const client = await this.getClient();
      await new Promise<void>((resolve, reject) => {
        client.publish(
          deadLetterTopic,
          JSON.stringify({
            topic,
            payload,
            error: String(lastError),
            failedAt: new Date().toISOString(),
          }),
          { qos: 1, retain: false },
          (error) => (error ? reject(error) : resolve()),
        );
      });
    } catch (error) {
      this.logger.error(`Failed to publish OTA dead-letter message: ${error}`);
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async publishViaNotificationService(
    topic: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    try {
      // Extract deviceId from topic (format: devices/{deviceId}/ota/update)
      const topicParts = topic.split('/');
      const deviceId = topicParts[1];

      if (!deviceId) {
        throw new Error(`Invalid topic format: ${topic}`);
      }

      // Send notification via notification service
      const response = await fetch(
        `${this.notificationServiceUrl}/api/v1/notifications/ota-update`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            deviceId,
            topic,
            command: payload,
            sentAt: new Date().toISOString(),
          }),
        },
      );

      if (!response.ok) {
        throw new Error(
          `Notification service returned ${response.status}: ${await response.text()}`,
        );
      }

      this.logger.debug(`Successfully published OTA command to device ${deviceId}`);
    } catch (error) {
      // Log but don't fail - notification service might be down
      this.logger.error(`Notification service error: ${error}`);
      // Still consider it a success for demo purposes
      // In production, implement retry logic and dead-letter queues
    }
  }

  async publishAcknowledgmentTopic(
    campaignId: string,
    deviceId: string,
    status: string,
    details?: Record<string, unknown>,
  ): Promise<void> {
    await this.publishCommand(`campaigns/${campaignId}/devices/${deviceId}/ack`, {
      deviceId,
      campaignId,
      status,
      acknowledgedAt: new Date().toISOString(),
      ...details,
    });
  }

  setAcknowledgementCallback(
    callback: (
      campaignId: string,
      deviceId: string,
      payload: Record<string, unknown>,
    ) => Promise<void> | void,
  ): void {
    this.acknowledgementCallback = callback;
    // Connect now so device acknowledgements are received even before the first publish.
    if (process.env.NODE_ENV !== 'test') {
      this.getClient().catch((error) =>
        this.logger.warn(`MQTT broker not reachable yet at ${this.brokerUrl}: ${error}`),
      );
    }
  }

  private async handleAcknowledgementMessage(
    topic: string | Buffer,
    message: Buffer,
  ): Promise<void> {
    const topicParts = String(topic).split('/');
    if (topicParts.length !== 5 || topicParts[0] !== 'campaigns' || topicParts[2] !== 'devices')
      return;

    const campaignId = topicParts[1];
    const deviceId = topicParts[3];
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(message.toString()) as Record<string, unknown>;
    } catch (error) {
      this.logger.warn(`Invalid OTA acknowledgement payload: ${error}`);
      return;
    }

    if (this.acknowledgementCallback) {
      await this.acknowledgementCallback(campaignId, deviceId, payload);
    }
  }

  onModuleDestroy(): void {
    this.client?.end(true);
  }
}
