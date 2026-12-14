package com.devicemanagement.deviceapi.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.time.LocalDateTime;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;

/** A device certificate that must no longer be accepted (published in the revocation list). */
@Entity
@Table(name = "device_certificate_revocations")
@Getter
@Setter
@NoArgsConstructor
public class DeviceCertificateRevocationEntity {

  /** The certificate's serial number, in hex. */
  @Id
  @Column(name = "certificate_id", nullable = false, updatable = false)
  private String certificateId;

  @Column(name = "serial_number", nullable = false)
  private String serialNumber;

  /** UTC. */
  @Column(name = "revoked_at", nullable = false)
  private LocalDateTime revokedAt;

  /** SUPERSEDED (a new certificate replaced it) or REVOKED (taken away by an operator). */
  @Column(name = "reason", nullable = false)
  private String reason;
}
