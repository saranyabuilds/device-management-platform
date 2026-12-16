import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { currentActor, requestContext } from '@device-management-platform/auth';

/**
 * Where an event comes from. 'access' (sign-ins, users, roles) and 'device' (registration,
 * certificates) are written by device-api, which copies them into this table from its outbox.
 */
export type AuditSource = 'firmware' | 'campaign' | 'signing-key' | 'audit' | 'access' | 'device';

export const AUDIT_SOURCES: readonly AuditSource[] = [
  'firmware',
  'campaign',
  'signing-key',
  'access',
  'device',
  'audit',
];

/** One entry in the platform audit trail. Entries are never changed or deleted. */
export interface AuditEvent {
  readonly id: string;
  readonly occurredAt: string;
  /** Email of the signed-in user, "anonymous" (HTTP without a token) or "system". */
  readonly actor: string;
  readonly actorName: string | null;
  readonly ipAddress: string | null;
  readonly source: AuditSource;
  /** What happened, for example UPLOAD, APPROVE, STARTED, PAUSED, KEY_ROTATED, EXPORTED. */
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  /** Human-readable name at the time, for example "SENSOR-HUB-X1 2.1.0" or a campaign name. */
  readonly resourceName: string | null;
  readonly details: Record<string, unknown>;
}

export interface NewAuditEvent {
  /** Reuse the id of a per-entity entry (firmware or campaign) so the two can be matched. */
  readonly id?: string;
  readonly occurredAt?: string | Date;
  /** Set only when the actor is not the current request's user. */
  readonly actor?: string;
  readonly source: AuditSource;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly resourceName?: string | null;
  readonly details?: Record<string, unknown>;
}

export interface AuditQuery {
  readonly from?: string;
  readonly to?: string;
  readonly actor?: string;
  readonly source?: string;
  readonly action?: string;
  /** Matches resource name or ID, actor, or any text in the details. */
  readonly search?: string;
  readonly page?: number;
  readonly pageSize?: number;
}

export interface AuditPage {
  readonly items: AuditEvent[];
  readonly total: number;
  /** Zero-based. */
  readonly page: number;
  readonly pageSize: number;
}

export interface AuditFilterOptions {
  readonly sources: readonly AuditSource[];
  readonly actions: string[];
  readonly actors: string[];
}

export const MAX_PAGE_SIZE = 200;
export const MAX_EXPORT_ROWS = 10_000;

/**
 * The platform audit trail for compliance review: who did what to which firmware, campaign,
 * signing key, user, role or device, and when. Stored in one append-only table (a trigger refuses updates and deletes),
 * so deleting a campaign or firmware build keeps its history.
 */
@Injectable()
export class AuditService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AuditService.name);
  private pool: Pool | null = null;
  /** Used when no database is configured (tests, quick local runs). */
  private readonly memory: AuditEvent[] = [];

  async onModuleInit(): Promise<void> {
    const connectionString = process.env.FIRMWARE_DATABASE_URL;
    if (!connectionString) {
      this.logger.warn('FIRMWARE_DATABASE_URL is not set; the audit trail is kept in memory');
      return;
    }
    this.pool = new Pool({ connectionString });
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS audit_events (
        id TEXT PRIMARY KEY,
        occurred_at TIMESTAMPTZ NOT NULL,
        actor TEXT NOT NULL,
        actor_name TEXT,
        ip_address TEXT,
        source TEXT NOT NULL,
        action TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        resource_name TEXT,
        details JSONB NOT NULL DEFAULT '{}'::jsonb
      );
      CREATE INDEX IF NOT EXISTS audit_events_occurred_idx ON audit_events (occurred_at DESC, id);
      CREATE INDEX IF NOT EXISTS audit_events_actor_idx ON audit_events (actor);
      CREATE INDEX IF NOT EXISTS audit_events_resource_idx ON audit_events (resource_type, resource_id);

      CREATE OR REPLACE FUNCTION audit_events_append_only() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'audit_events is append-only';
      END;
      $$ LANGUAGE plpgsql;

      DROP TRIGGER IF EXISTS audit_events_append_only ON audit_events;
      CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON audit_events
        FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();
    `);
    this.logger.log('Audit trail PostgreSQL persistence initialized');
  }

  /** After every table exists: copy history recorded before this trail existed. */
  async onApplicationBootstrap(): Promise<void> {
    if (!this.pool) return;
    try {
      const copied = await this.backfill();
      if (copied > 0) this.logger.log(`Copied ${copied} earlier entries into the audit trail`);
    } catch (error) {
      this.logger.error(`Audit backfill failed: ${(error as Error).message}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
  }

  /** Records an event. The actor and address come from the current request unless given. */
  async record(event: NewAuditEvent): Promise<AuditEvent> {
    const context = requestContext.current();
    const occurredAt =
      event.occurredAt instanceof Date
        ? event.occurredAt.toISOString()
        : (event.occurredAt ?? new Date().toISOString());
    const actor = event.actor ?? currentActor();
    const fromRequestUser = context?.user && context.user.email === actor;
    const stored: AuditEvent = {
      id: event.id ?? randomUUID(),
      occurredAt,
      actor,
      actorName: fromRequestUser ? (context.user?.name ?? null) : null,
      ipAddress: context?.ipAddress ?? null,
      source: event.source,
      action: event.action,
      resourceType: event.resourceType,
      resourceId: event.resourceId,
      resourceName: event.resourceName ?? null,
      details: event.details ?? {},
    };

    if (!this.pool) {
      if (!this.memory.some((existing) => existing.id === stored.id)) this.memory.push(stored);
      return stored;
    }
    await this.pool.query(
      `INSERT INTO audit_events
         (id, occurred_at, actor, actor_name, ip_address, source, action, resource_type,
          resource_id, resource_name, details)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO NOTHING`,
      [
        stored.id,
        stored.occurredAt,
        stored.actor,
        stored.actorName,
        stored.ipAddress,
        stored.source,
        stored.action,
        stored.resourceType,
        stored.resourceId,
        stored.resourceName,
        JSON.stringify(stored.details),
      ],
    );
    return stored;
  }

  /** For callers that cannot wait (synchronous code paths): a failure is logged, not thrown. */
  recordInBackground(event: NewAuditEvent): void {
    this.record(event).catch((error: Error) =>
      this.logger.error(
        `Could not record audit event ${event.source}/${event.action}: ${error.message}`,
      ),
    );
  }

  async query(query: AuditQuery, limit?: number): Promise<AuditPage> {
    const pageSize = limit ?? clamp(Number(query.pageSize) || 25, 1, MAX_PAGE_SIZE);
    const page = limit ? 0 : Math.max(0, Math.floor(Number(query.page) || 0));

    if (!this.pool) {
      const matching = this.memory
        .filter((event) => matchesInMemory(event, query))
        .sort(newestFirst);
      return {
        items: matching.slice(page * pageSize, page * pageSize + pageSize),
        total: matching.length,
        page,
        pageSize,
      };
    }

    const { where, values } = buildWhere(query);
    const total = await this.pool.query(
      `SELECT COUNT(*)::int AS total FROM audit_events ${where}`,
      values,
    );
    const rows = await this.pool.query(
      `SELECT id, occurred_at, actor, actor_name, ip_address, source, action, resource_type,
              resource_id, resource_name, details
         FROM audit_events ${where}
        ORDER BY occurred_at DESC, id DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, page * pageSize],
    );
    return {
      items: rows.rows.map(fromRow),
      total: total.rows[0]?.total ?? 0,
      page,
      pageSize,
    };
  }

  async filterOptions(): Promise<AuditFilterOptions> {
    if (!this.pool) {
      return {
        sources: AUDIT_SOURCES,
        actions: [...new Set(this.memory.map((event) => event.action))].sort(),
        actors: [...new Set(this.memory.map((event) => event.actor))].sort(),
      };
    }
    const [actions, actors] = await Promise.all([
      this.pool.query('SELECT DISTINCT action FROM audit_events ORDER BY action'),
      this.pool.query('SELECT DISTINCT actor FROM audit_events ORDER BY actor'),
    ]);
    return {
      sources: AUDIT_SOURCES,
      actions: actions.rows.map((row) => row.action),
      actors: actors.rows.map((row) => row.actor),
    };
  }

  /** CSV of every match (up to MAX_EXPORT_ROWS, newest first). The export itself is recorded. */
  async exportCsv(query: AuditQuery): Promise<{ csv: string; rows: number; truncated: boolean }> {
    const result = await this.query(query, MAX_EXPORT_ROWS);
    const header = [
      'Time (UTC)',
      'Actor',
      'Actor name',
      'IP address',
      'Source',
      'Action',
      'Resource type',
      'Resource ID',
      'Resource name',
      'Details',
    ];
    const lines = result.items.map((event) =>
      [
        event.occurredAt,
        event.actor,
        event.actorName ?? '',
        event.ipAddress ?? '',
        event.source,
        event.action,
        event.resourceType,
        event.resourceId,
        event.resourceName ?? '',
        JSON.stringify(event.details),
      ]
        .map(csvField)
        .join(','),
    );
    const truncated = result.total > result.items.length;
    await this.record({
      source: 'audit',
      action: 'EXPORTED',
      resourceType: 'audit-log',
      resourceId: 'audit-log',
      resourceName: 'Audit log',
      details: { filters: cleanQuery(query), rows: result.items.length, truncated },
    });
    return {
      csv: [header.join(','), ...lines].join('\r\n') + '\r\n',
      rows: result.items.length,
      truncated,
    };
  }

  /** Copies firmware and campaign history recorded before audit_events existed. Idempotent. */
  private async backfill(): Promise<number> {
    if (!this.pool) return 0;
    let copied = 0;
    const tables = await this.pool.query(
      `SELECT to_regclass('firmware_audit_logs') IS NOT NULL AS firmware,
              to_regclass('firmware_artifacts') IS NOT NULL AS artifacts,
              to_regclass('ota_campaigns') IS NOT NULL AS campaigns`,
    );
    const { firmware, artifacts, campaigns } = tables.rows[0] ?? {};

    if (firmware && artifacts) {
      const result = await this.pool.query(`
        INSERT INTO audit_events
          (id, occurred_at, actor, source, action, resource_type, resource_id, resource_name, details)
        SELECT l.id, l.timestamp, COALESCE(l.entry->>'actor', 'system'), 'firmware',
               COALESCE(l.entry->>'operation', 'UNKNOWN'), 'firmware', l.firmware_id,
               CASE WHEN a.id IS NULL THEN NULL ELSE a.model_id || ' ' || a.version END,
               COALESCE(l.entry->'details', '{}'::jsonb)
          FROM firmware_audit_logs l
          LEFT JOIN firmware_artifacts a ON a.id = l.firmware_id
        ON CONFLICT (id) DO NOTHING`);
      copied += result.rowCount ?? 0;
    }
    if (campaigns) {
      const result = await this.pool.query(`
        INSERT INTO audit_events
          (id, occurred_at, actor, source, action, resource_type, resource_id, resource_name, details)
        SELECT e->>'id', (e->>'timestamp')::timestamptz, COALESCE(e->>'actor', 'system'),
               'campaign', COALESCE(e->>'eventType', 'UNKNOWN'), 'campaign', c.id,
               c.metadata->>'name', COALESCE(e->'details', '{}'::jsonb)
          FROM ota_campaigns c,
               jsonb_array_elements(COALESCE(c.metadata->'auditEntries', '[]'::jsonb)) e
         WHERE e->>'id' IS NOT NULL AND e->>'timestamp' IS NOT NULL
        ON CONFLICT (id) DO NOTHING`);
      copied += result.rowCount ?? 0;
    }
    return copied;
  }
}

function buildWhere(query: AuditQuery): { where: string; values: unknown[] } {
  const clauses: string[] = [];
  const values: unknown[] = [];
  const add = (clause: (placeholder: string) => string, value: unknown) => {
    values.push(value);
    clauses.push(clause(`$${values.length}`));
  };
  const from = parseDate(query.from);
  const to = parseDate(query.to);
  if (from) add((p) => `occurred_at >= ${p}`, from);
  if (to) add((p) => `occurred_at <= ${p}`, to);
  if (query.actor?.trim()) add((p) => `actor ILIKE ${p}`, `%${escapeLike(query.actor.trim())}%`);
  if (query.source?.trim()) add((p) => `source = ${p}`, query.source.trim());
  if (query.action?.trim()) add((p) => `action = ${p}`, query.action.trim().toUpperCase());
  if (query.search?.trim()) {
    add(
      (p) =>
        `(resource_name ILIKE ${p} OR resource_id ILIKE ${p} OR actor ILIKE ${p} ` +
        `OR details::text ILIKE ${p})`,
      `%${escapeLike(query.search.trim())}%`,
    );
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', values };
}

function matchesInMemory(event: AuditEvent, query: AuditQuery): boolean {
  const from = parseDate(query.from);
  const to = parseDate(query.to);
  const time = Date.parse(event.occurredAt);
  if (from && time < from.getTime()) return false;
  if (to && time > to.getTime()) return false;
  const contains = (value: string | null, needle: string) =>
    (value ?? '').toLowerCase().includes(needle.toLowerCase());
  if (query.actor?.trim() && !contains(event.actor, query.actor.trim())) return false;
  if (query.source?.trim() && event.source !== query.source.trim()) return false;
  if (query.action?.trim() && event.action !== query.action.trim().toUpperCase()) return false;
  const search = query.search?.trim();
  if (
    search &&
    ![event.resourceName, event.resourceId, event.actor, JSON.stringify(event.details)].some(
      (value) => contains(value, search),
    )
  ) {
    return false;
  }
  return true;
}

function fromRow(row: Record<string, unknown>): AuditEvent {
  return {
    id: String(row['id']),
    occurredAt: new Date(row['occurred_at'] as string | Date).toISOString(),
    actor: String(row['actor']),
    actorName: (row['actor_name'] as string | null) ?? null,
    ipAddress: (row['ip_address'] as string | null) ?? null,
    source: row['source'] as AuditSource,
    action: String(row['action']),
    resourceType: String(row['resource_type']),
    resourceId: String(row['resource_id']),
    resourceName: (row['resource_name'] as string | null) ?? null,
    details: (row['details'] as Record<string, unknown>) ?? {},
  };
}

const newestFirst = (a: AuditEvent, b: AuditEvent) =>
  b.occurredAt.localeCompare(a.occurredAt) || b.id.localeCompare(a.id);

function parseDate(value: string | undefined): Date | null {
  if (!value?.trim()) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Quotes a CSV field, and stops spreadsheet apps from running text that starts like a formula. */
function csvField(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function cleanQuery(query: AuditQuery): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of ['from', 'to', 'actor', 'source', 'action', 'search'] as const) {
    const value = query[key];
    if (typeof value === 'string' && value.trim()) result[key] = value.trim();
  }
  return result;
}
