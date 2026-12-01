import { Injectable, Logger } from '@nestjs/common';
import { Pool } from 'pg';
import { AuditLogEntry, FirmwareMetadata } from '@device-management-platform/firmware-domain';

@Injectable()
export class FirmwareRepositoryService {
  private readonly logger = new Logger(FirmwareRepositoryService.name);
  private readonly pool: Pool | null;

  constructor() {
    this.pool = process.env.FIRMWARE_DATABASE_URL
      ? new Pool({
          connectionString: process.env.FIRMWARE_DATABASE_URL,
          ssl:
            process.env.FIRMWARE_DATABASE_SSL === 'true'
              ? { rejectUnauthorized: false }
              : undefined,
        })
      : null;
  }

  async initialize(): Promise<void> {
    if (!this.pool) return;
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS firmware_artifacts (
        id TEXT PRIMARY KEY,
        model_id TEXT NOT NULL,
        version TEXT NOT NULL,
        metadata JSONB NOT NULL,
        UNIQUE(model_id, version)
      );
      CREATE TABLE IF NOT EXISTS firmware_audit_logs (
        id TEXT PRIMARY KEY,
        firmware_id TEXT NOT NULL,
        timestamp TIMESTAMPTZ NOT NULL,
        entry JSONB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS firmware_audit_firmware_idx
        ON firmware_audit_logs (firmware_id, timestamp DESC);
    `);
    this.logger.log('Firmware PostgreSQL persistence initialized');
  }

  async find(id: string): Promise<FirmwareMetadata | null> {
    if (!this.pool) return null;
    const result = await this.pool.query('SELECT metadata FROM firmware_artifacts WHERE id = $1', [
      id,
    ]);
    return result.rows[0]?.metadata ?? null;
  }

  async findByModel(modelId: string): Promise<FirmwareMetadata[]> {
    if (!this.pool) return [];
    const result = await this.pool.query(
      "SELECT metadata FROM firmware_artifacts WHERE model_id = $1 ORDER BY metadata->>'createdAt' DESC",
      [modelId],
    );
    return result.rows.map((row) => row.metadata);
  }

  async findAll(): Promise<FirmwareMetadata[]> {
    if (!this.pool) return [];
    const result = await this.pool.query('SELECT metadata FROM firmware_artifacts');
    return result.rows.map((row) => row.metadata);
  }

  async findVersion(modelId: string, version: string): Promise<FirmwareMetadata | null> {
    if (!this.pool) return null;
    const result = await this.pool.query(
      'SELECT metadata FROM firmware_artifacts WHERE model_id = $1 AND version = $2',
      [modelId, version],
    );
    return result.rows[0]?.metadata ?? null;
  }

  async create(firmware: FirmwareMetadata): Promise<void> {
    await this.save(firmware);
  }

  async update(_id: string, firmware: FirmwareMetadata): Promise<void> {
    await this.save(firmware);
  }

  async save(firmware: FirmwareMetadata): Promise<void> {
    if (!this.pool) return;
    await this.pool.query(
      `
      INSERT INTO firmware_artifacts (id, model_id, version, metadata)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (id) DO UPDATE SET
        model_id = EXCLUDED.model_id,
        version = EXCLUDED.version,
        metadata = EXCLUDED.metadata
    `,
      [firmware.id, firmware.modelId, firmware.version, firmware],
    );
  }

  async delete(id: string): Promise<void> {
    if (!this.pool) return;
    await this.pool.query('DELETE FROM firmware_artifacts WHERE id = $1', [id]);
  }

  async addAudit(entry: AuditLogEntry): Promise<void> {
    if (!this.pool) return;
    await this.pool.query(
      `
      INSERT INTO firmware_audit_logs (id, firmware_id, timestamp, entry)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (id) DO UPDATE SET entry = EXCLUDED.entry
    `,
      [entry.id, entry.firmwareId, entry.timestamp, entry],
    );
  }

  async getAuditLogs(firmwareId: string): Promise<AuditLogEntry[]> {
    if (!this.pool) return [];
    const result = await this.pool.query(
      'SELECT entry FROM firmware_audit_logs WHERE firmware_id = $1 ORDER BY timestamp DESC',
      [firmwareId],
    );
    return result.rows.map((row) => row.entry);
  }

  isEnabled(): boolean {
    return this.pool !== null;
  }
}
