import { Injectable, Logger } from '@nestjs/common';
import { AsyncLocalStorage } from 'async_hooks';
import { Pool, PoolClient } from 'pg';

/** The transaction of the campaign operation in progress, and the campaigns it has locked. */
interface LockScope {
  readonly client: PoolClient;
  readonly locked: Set<string>;
}

/** Key of the PostgreSQL advisory lock held by the copy of firmware-api running the scheduler. */
const SCHEDULER_LOCK_KEY = 7_401_001;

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
  private readonly scope = new AsyncLocalStorage<LockScope>();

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

  /**
   * Runs `operation` in a transaction holding the campaign's row lock, so copies of firmware-api
   * change a campaign one at a time. `operation` receives the campaign as stored when the lock
   * was taken, or `undefined` when this operation already holds the lock (a nested call), when
   * there is no database, or when the campaign does not exist. Saves inside `operation` join the
   * transaction, which commits when it returns and rolls back when it throws.
   */
  async withLock<T>(
    id: string,
    operation: (stored: Record<string, unknown> | null | undefined) => Promise<T>,
  ): Promise<T> {
    if (!this.pool) return operation(undefined);
    const current = this.scope.getStore();
    if (current?.locked.has(id)) return operation(undefined);
    if (current) {
      const stored = await this.lockRow(current.client, id);
      current.locked.add(id);
      return operation(stored);
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const stored = await this.lockRow(client, id);
      const result = await this.scope.run({ client, locked: new Set([id]) }, () =>
        operation(stored),
      );
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async lockRow(client: PoolClient, id: string): Promise<Record<string, unknown> | null> {
    const result = await client.query(
      'SELECT metadata FROM ota_campaigns WHERE id = $1 FOR UPDATE',
      [id],
    );
    return result.rows[0]?.metadata ?? null;
  }

  /**
   * Runs `work` only if no other copy of firmware-api is running it (a PostgreSQL advisory
   * lock); returns false when skipped. Without a database it always runs.
   */
  async asSchedulerLeader(work: () => Promise<void>): Promise<boolean> {
    if (!this.pool) {
      await work();
      return true;
    }
    const client = await this.pool.connect();
    try {
      const result = await client.query('SELECT pg_try_advisory_lock($1) AS acquired', [
        SCHEDULER_LOCK_KEY,
      ]);
      if (!result.rows[0]?.acquired) return false;
      try {
        await work();
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [SCHEDULER_LOCK_KEY]);
      }
      return true;
    } finally {
      client.release();
    }
  }

  private db(): Pool | PoolClient {
    return this.scope.getStore()?.client ?? (this.pool as Pool);
  }

  async save(campaign: Record<string, unknown>): Promise<void> {
    if (!this.pool) return;
    const id = String(campaign.id);
    const status = String(campaign.status);
    await this.db().query(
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
    const db = this.db();
    await db.query('DELETE FROM ota_campaign_devices WHERE campaign_id = $1', [id]);
    await db.query('DELETE FROM ota_campaign_audit WHERE campaign_id = $1', [id]);
    await db.query('DELETE FROM ota_campaigns WHERE id = $1', [id]);
  }
}
