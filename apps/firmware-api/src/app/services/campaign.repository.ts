import { Injectable, Logger } from '@nestjs/common';
import { Pool } from 'pg';

export interface CampaignRecord {
  id: string;
  metadata: Record<string, unknown>;
  status: string;
  updated_at: string;
}

@Injectable()
export class CampaignRepositoryService {
  private readonly logger = new Logger(CampaignRepositoryService.name);
  private readonly pool: Pool | null;

  constructor() {
    this.pool = process.env.CAMPAIGN_DATABASE_URL
      ? new Pool({
          connectionString: process.env.CAMPAIGN_DATABASE_URL,
          ssl:
            process.env.CAMPAIGN_DATABASE_SSL === 'true'
              ? { rejectUnauthorized: false }
              : undefined,
        })
      : null;
  }

  async initialize(): Promise<void> {
    if (!this.pool) return;
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ota_campaigns (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        metadata JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS ota_campaign_devices (
        campaign_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        status TEXT NOT NULL,
        metadata JSONB NOT NULL,
        PRIMARY KEY (campaign_id, device_id)
      );
      CREATE TABLE IF NOT EXISTS ota_campaign_audit (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        timestamp TIMESTAMPTZ NOT NULL,
        metadata JSONB NOT NULL
      );
    `);
    this.logger.log('OTA campaign PostgreSQL persistence initialized');
  }

  isEnabled(): boolean {
    return this.pool !== null;
  }

  async findAll(): Promise<Record<string, unknown>[]> {
    if (!this.pool) return [];
    const result = await this.pool.query(
      'SELECT metadata FROM ota_campaigns ORDER BY created_at DESC',
    );
    return result.rows.map((row) => row.metadata);
  }

  async find(id: string): Promise<Record<string, unknown> | null> {
    if (!this.pool) return null;
    const result = await this.pool.query('SELECT metadata FROM ota_campaigns WHERE id = $1', [id]);
    return result.rows[0]?.metadata ?? null;
  }

  async save(campaign: Record<string, unknown>): Promise<void> {
    if (!this.pool) return;
    const id = String(campaign.id);
    const status = String(campaign.status);
    await this.pool.query(
      `
      INSERT INTO ota_campaigns (id, status, metadata, updated_at)
      VALUES ($1, $2, $3, NOW())
      ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, metadata = EXCLUDED.metadata, updated_at = NOW()
    `,
      [id, status, campaign],
    );
  }

  async delete(id: string): Promise<void> {
    if (!this.pool) return;
    await this.pool.query('DELETE FROM ota_campaign_devices WHERE campaign_id = $1', [id]);
    await this.pool.query('DELETE FROM ota_campaign_audit WHERE campaign_id = $1', [id]);
    await this.pool.query('DELETE FROM ota_campaigns WHERE id = $1', [id]);
  }
}
