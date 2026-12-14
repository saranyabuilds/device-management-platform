package com.devicemanagement.deviceapi.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.PostLoad;
import jakarta.persistence.PostPersist;
import jakarta.persistence.Table;
import jakarta.persistence.Transient;
import java.time.LocalDateTime;
import lombok.AccessLevel;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;
import org.springframework.data.domain.Persistable;

/**
 * Persistent form of a registered device. The certificate metadata is flattened into
 * {@code certificate_*} columns because it is always issued and read with its device.
 */
@Entity
@Table(name = "devices")
@Getter
@Setter
@NoArgsConstructor(access = AccessLevel.PUBLIC)
public class DeviceEntity implements Persistable<String> {

  @Id
  @Column(name = "id", nullable = false, updatable = false, length = 36)
  private String id;

  @Column(name = "serial_number", nullable = false, updatable = false)
  private String serialNumber;

  @Column(name = "device_model", nullable = false)
  private String deviceModel;

  @Column(name = "firmware_version", nullable = false)
  private String firmwareVersion;

  @Column(name = "customer_id", nullable = false)
  private String customerId;

  @Column(name = "location")
  private String location;

  @Column(name = "status", nullable = false)
  private String status;

  @Column(name = "registration_status", nullable = false)
  private String registrationStatus;

  @Column(name = "onboarding_status", nullable = false)
  private String onboardingStatus;

  @Column(name = "connectivity_status", nullable = false)
  private String connectivityStatus;

  @Column(name = "last_seen_at")
  private LocalDateTime lastSeenAt;

  @Column(name = "certificate_id")
  private String certificateId;

  @Column(name = "certificate_issuer_id")
  private String certificateIssuerId;

  @Column(name = "certificate_issuer_name")
  private String certificateIssuerName;

  @Column(name = "certificate_subject")
  private String certificateSubject;

  @Column(name = "certificate_fingerprint_sha256")
  private String certificateFingerprintSha256;

  @Column(name = "certificate_issued_at")
  private LocalDateTime certificateIssuedAt;

  @Column(name = "certificate_expires_at")
  private LocalDateTime certificateExpiresAt;

  @Column(name = "certificate_status")
  private String certificateStatus;

  /** PEM of the issued certificate; null until one is issued. */
  @Column(name = "certificate_pem")
  private String certificatePem;

  @Column(name = "created_at", nullable = false, updatable = false)
  private LocalDateTime createdAt;

  @Column(name = "updated_at", nullable = false)
  private LocalDateTime updatedAt;

  /**
   * IDs are assigned by the application, so tell Spring Data whether this is a new row.
   * This makes {@code save} issue an INSERT (and fail on a duplicate) instead of a merge.
   */
  @Transient
  @Getter(AccessLevel.NONE)
  @Setter(AccessLevel.NONE)
  private boolean newEntity = true;

  @Override
  public boolean isNew() {
    return newEntity;
  }

  @PostLoad
  @PostPersist
  void markNotNew() {
    this.newEntity = false;
  }
}
