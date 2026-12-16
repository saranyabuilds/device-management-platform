package com.devicemanagement.deviceapi.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.time.LocalDateTime;
import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.NoArgsConstructor;

/**
 * An audit event waiting to be copied into the platform audit trail (see AuditRelay). Same
 * columns as public.audit_events; details is a JSON object. occurredAt is UTC.
 */
@Entity
@Table(name = "audit_outbox")
@Getter
@NoArgsConstructor
@AllArgsConstructor
public class AuditOutboxEntity {

  @Id
  @Column(name = "id", nullable = false, updatable = false, length = 36)
  private String id;

  @Column(name = "occurred_at", nullable = false)
  private LocalDateTime occurredAt;

  @Column(name = "actor", nullable = false, length = 320)
  private String actor;

  @Column(name = "actor_name", length = 200)
  private String actorName;

  @Column(name = "ip_address", length = 64)
  private String ipAddress;

  @Column(name = "source", nullable = false, length = 50)
  private String source;

  @Column(name = "action", nullable = false, length = 100)
  private String action;

  @Column(name = "resource_type", nullable = false, length = 50)
  private String resourceType;

  @Column(name = "resource_id", nullable = false, length = 320)
  private String resourceId;

  @Column(name = "resource_name", length = 320)
  private String resourceName;

  @Column(name = "details", nullable = false, columnDefinition = "TEXT")
  private String details;
}
