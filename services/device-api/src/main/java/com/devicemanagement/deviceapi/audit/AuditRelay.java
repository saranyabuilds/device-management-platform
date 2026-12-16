package com.devicemanagement.deviceapi.audit;

import java.sql.Timestamp;
import java.util.List;
import java.util.Map;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

/**
 * Copies audit events from device-api's outbox into the platform audit trail,
 * public.audit_events, which firmware-api creates and serves (with filters and CSV export) and
 * keeps append-only. Until that table exists, events wait in the outbox. Rows are locked with
 * SKIP LOCKED and inserted with ON CONFLICT DO NOTHING, so several copies of device-api can run
 * the relay at once without losing or duplicating events. PostgreSQL only; off in tests.
 */
@Slf4j
@Component
@RequiredArgsConstructor
@ConditionalOnProperty(name = "app.audit.relay-enabled", havingValue = "true", matchIfMissing = true)
public class AuditRelay {

  static final int BATCH_SIZE = 500;

  private final JdbcTemplate jdbc;
  private boolean waitingReported;

  @Scheduled(
      initialDelayString = "${app.audit.relay-interval:5s}",
      fixedDelayString = "${app.audit.relay-interval:5s}")
  public void relayInBackground() {
    try {
      relay();
    } catch (RuntimeException exception) {
      log.warn("Could not copy audit events to the audit trail: {}", exception.getMessage());
    }
  }

  /** Copies one batch; returns how many events were copied. */
  @Transactional
  public int relay() {
    Boolean trailExists =
        jdbc.queryForObject("SELECT to_regclass('public.audit_events') IS NOT NULL", Boolean.class);
    if (!Boolean.TRUE.equals(trailExists)) {
      if (!waitingReported) {
        log.info("Audit trail table not created yet (firmware-api creates it); events wait in the outbox");
        waitingReported = true;
      }
      return 0;
    }

    List<Map<String, Object>> rows =
        jdbc.queryForList(
            "SELECT id, occurred_at, actor, actor_name, ip_address, source, action, resource_type,"
                + " resource_id, resource_name, details FROM device_api.audit_outbox"
                + " ORDER BY occurred_at LIMIT ? FOR UPDATE SKIP LOCKED",
            BATCH_SIZE);
    if (rows.isEmpty()) {
      return 0;
    }

    jdbc.batchUpdate(
        "INSERT INTO public.audit_events (id, occurred_at, actor, actor_name, ip_address, source,"
            + " action, resource_type, resource_id, resource_name, details)"
            + " VALUES (?, CAST(? AS timestamp) AT TIME ZONE 'UTC', ?, ?, ?, ?, ?, ?, ?, ?,"
            + " CAST(? AS jsonb)) ON CONFLICT (id) DO NOTHING",
        rows.stream()
            .map(
                row ->
                    new Object[] {
                      row.get("id"),
                      (Timestamp) row.get("occurred_at"),
                      row.get("actor"),
                      row.get("actor_name"),
                      row.get("ip_address"),
                      row.get("source"),
                      row.get("action"),
                      row.get("resource_type"),
                      row.get("resource_id"),
                      row.get("resource_name"),
                      row.get("details")
                    })
            .toList());
    jdbc.batchUpdate(
        "DELETE FROM device_api.audit_outbox WHERE id = ?",
        rows.stream().map(row -> new Object[] {row.get("id")}).toList());
    log.debug("Copied {} audit events to the audit trail", rows.size());
    return rows.size();
  }
}
