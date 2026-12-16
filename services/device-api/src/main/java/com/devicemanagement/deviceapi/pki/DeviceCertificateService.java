package com.devicemanagement.deviceapi.pki;

import com.devicemanagement.deviceapi.config.DeviceRegistrationProperties;
import com.devicemanagement.deviceapi.dto.DeviceCertificateMetadata;
import com.devicemanagement.deviceapi.dto.DeviceCertificateResponse;
import com.devicemanagement.deviceapi.exception.DeviceNotFoundException;
import com.devicemanagement.deviceapi.persistence.DeviceCertificateRevocationEntity;
import com.devicemanagement.deviceapi.persistence.DeviceCertificateRevocationRepository;
import com.devicemanagement.deviceapi.persistence.DeviceEntity;
import com.devicemanagement.deviceapi.persistence.DeviceRepository;
import com.devicemanagement.deviceapi.service.DeviceCertificateStatus;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import com.devicemanagement.deviceapi.audit.AuditTrail;
import java.security.PublicKey;
import java.util.Map;
import java.security.cert.CertificateEncodingException;
import java.security.cert.X509Certificate;
import java.time.Clock;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.http.HttpStatus;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

/**
 * Issues and revokes device certificates and keeps the published revocation list current. A
 * device has at most one valid certificate: issuing a new one revokes the previous one.
 */
@Slf4j
@Service
public class DeviceCertificateService {

  private final DeviceCertificateAuthority authority;
  private final DeviceRepository deviceRepository;
  private final DeviceCertificateRevocationRepository revocationRepository;
  private final DeviceRegistrationProperties registrationProperties;
  private final Clock clock;
  private final AuditTrail auditTrail;

  public DeviceCertificateService(
      DeviceCertificateAuthority authority,
      DeviceRepository deviceRepository,
      DeviceCertificateRevocationRepository revocationRepository,
      DeviceRegistrationProperties registrationProperties,
      Clock clock,
      AuditTrail auditTrail) {
    this.authority = authority;
    this.deviceRepository = deviceRepository;
    this.revocationRepository = revocationRepository;
    this.registrationProperties = registrationProperties;
    this.clock = clock;
    this.auditTrail = auditTrail;
  }

  /** Publishes the revocation list at startup and daily, before the published one expires. */
  @EventListener(ApplicationReadyEvent.class)
  @Scheduled(cron = "${app.devices.ca.crl-refresh-cron:0 0 3 * * *}")
  @Transactional(readOnly = true)
  public void publishRevocationList() {
    authority.publishRevocationList(
        revocationRepository.findAll().stream()
            .map(
                entry ->
                    new DeviceCertificateAuthority.RevokedCertificate(
                        entry.getCertificateId(),
                        entry.getRevokedAt().toInstant(ZoneOffset.UTC),
                        "SUPERSEDED".equals(entry.getReason())))
            .toList());
  }

  @Transactional
  public DeviceCertificateResponse issue(String serialNumber, String publicKeyPem) {
    PublicKey publicKey = parsePublicKey(publicKeyPem);
    DeviceEntity device = lockDevice(serialNumber);
    String previous = device.getCertificateId();
    boolean replaced = revokeCurrent(device, "SUPERSEDED");
    X509Certificate certificate = applyNewCertificate(device, publicKey);
    deviceRepository.save(device);
    if (replaced) {
      revocationRepository.flush();
      // A session opened with the old certificate is closed; the device reconnects with the new one.
      authority.requestDisconnect(List.of(device.getSerialNumber()));
      publishRevocationList();
    }
    log.info(
        "Issued certificate {} for device {}{}",
        device.getCertificateId(),
        device.getSerialNumber(),
        replaced ? " (previous certificate revoked)" : "");
    if (replaced) {
      auditTrail.record(
          certificateEvent(device, "CERTIFICATE_REVOKED", Map.of("certificateId", previous, "reason", "SUPERSEDED")));
    }
    return new DeviceCertificateResponse(
        metadataOf(device), DeviceCertificateAuthority.pem(certificate), authority.caCertificatePem());
  }

  @Transactional
  public DeviceCertificateMetadata revoke(String serialNumber) {
    DeviceEntity device = lockDevice(serialNumber);
    if (!revokeCurrent(device, "REVOKED")) {
      throw new ResponseStatusException(
          HttpStatus.CONFLICT, "Device " + device.getSerialNumber() + " has no valid certificate");
    }
    deviceRepository.save(device);
    revocationRepository.flush();
    authority.requestDisconnect(List.of(device.getSerialNumber()));
    publishRevocationList();
    log.info("Revoked certificate {} of device {}", device.getCertificateId(), device.getSerialNumber());
    auditTrail.record(
        certificateEvent(
            device,
            "CERTIFICATE_REVOKED",
            Map.of("certificateId", device.getCertificateId(), "reason", "REVOKED")));
    return metadataOf(device);
  }

  /**
   * Signs a certificate for this public key and records it on the device; the caller saves the
   * device. Used at registration, when the device has no certificate yet.
   */
  public X509Certificate applyNewCertificate(DeviceEntity device, PublicKey publicKey) {
    X509Certificate certificate =
        authority.issueDeviceCertificate(device.getSerialNumber(), publicKey);
    device.setCertificateId(certificate.getSerialNumber().toString(16));
    device.setCertificateIssuerId(registrationProperties.certificate().issuerId());
    device.setCertificateIssuerName(registrationProperties.certificate().issuerName());
    device.setCertificateSubject(certificate.getSubjectX500Principal().getName());
    device.setCertificateFingerprintSha256(fingerprint(certificate));
    // When it was issued; the certificate itself is valid from a few minutes earlier (clock skew).
    device.setCertificateIssuedAt(LocalDateTime.now(clock).truncatedTo(ChronoUnit.MICROS));
    device.setCertificateExpiresAt(utc(certificate.getNotAfter().toInstant()));
    device.setCertificateStatus(DeviceCertificateStatus.ISSUED.name());
    device.setCertificatePem(DeviceCertificateAuthority.pem(certificate));
    device.setUpdatedAt(LocalDateTime.now(clock).truncatedTo(ChronoUnit.MICROS));
    auditTrail.record(
        certificateEvent(
            device,
            "CERTIFICATE_ISSUED",
            Map.of(
                "certificateId", device.getCertificateId(),
                "expiresAt", device.getCertificateExpiresAt().toString())));
    return certificate;
  }

  private static AuditTrail.Event certificateEvent(
      DeviceEntity device, String action, Map<String, ?> details) {
    return new AuditTrail.Event(
        AuditTrail.SOURCE_DEVICE,
        action,
        "device",
        device.getSerialNumber(),
        device.getSerialNumber(),
        details);
  }

  /** The public key of the device's valid (issued, unexpired) certificate, if it has one. */
  @Transactional(readOnly = true)
  public Optional<PublicKey> activePublicKey(String serialNumber) {
    return deviceRepository
        .findBySerialNumber(normalize(serialNumber))
        .filter(device -> DeviceCertificateStatus.ISSUED.name().equals(device.getCertificateStatus()))
        .filter(device -> device.getCertificatePem() != null)
        .filter(
            device ->
                device.getCertificateExpiresAt() != null
                    && device.getCertificateExpiresAt().isAfter(LocalDateTime.now(clock)))
        .map(device -> DeviceCertificateAuthority.parseCertificate(device.getCertificatePem()))
        .map(X509Certificate::getPublicKey);
  }

  public static PublicKey parsePublicKey(String publicKeyPem) {
    try {
      return DeviceCertificateAuthority.parsePublicKey(publicKeyPem);
    } catch (IllegalArgumentException exception) {
      throw new ResponseStatusException(HttpStatus.BAD_REQUEST, exception.getMessage());
    }
  }

  private DeviceEntity lockDevice(String serialNumber) {
    String normalized = normalize(serialNumber);
    return deviceRepository
        .findBySerialNumberForUpdate(normalized)
        .orElseThrow(() -> new DeviceNotFoundException(normalized));
  }

  /** Revokes the device's current certificate, if it has a valid one. */
  private boolean revokeCurrent(DeviceEntity device, String reason) {
    if (device.getCertificatePem() == null
        || !DeviceCertificateStatus.ISSUED.name().equals(device.getCertificateStatus())) {
      return false;
    }
    DeviceCertificateRevocationEntity revocation = new DeviceCertificateRevocationEntity();
    revocation.setCertificateId(device.getCertificateId());
    revocation.setSerialNumber(device.getSerialNumber());
    revocation.setRevokedAt(LocalDateTime.now(clock).truncatedTo(ChronoUnit.SECONDS));
    revocation.setReason(reason);
    revocationRepository.save(revocation);
    device.setCertificateStatus(DeviceCertificateStatus.REVOKED.name());
    device.setUpdatedAt(LocalDateTime.now(clock).truncatedTo(ChronoUnit.MICROS));
    return true;
  }

  private static DeviceCertificateMetadata metadataOf(DeviceEntity device) {
    return DeviceCertificateMetadata.builder()
        .certificateId(device.getCertificateId())
        .issuerId(device.getCertificateIssuerId())
        .issuerName(device.getCertificateIssuerName())
        .subject(device.getCertificateSubject())
        .fingerprintSha256(device.getCertificateFingerprintSha256())
        .issuedAt(device.getCertificateIssuedAt())
        .expiresAt(device.getCertificateExpiresAt())
        .status(device.getCertificateStatus())
        .build();
  }

  private static String fingerprint(X509Certificate certificate) {
    try {
      return HexFormat.of()
          .formatHex(MessageDigest.getInstance("SHA-256").digest(certificate.getEncoded()));
    } catch (NoSuchAlgorithmException | CertificateEncodingException exception) {
      throw new IllegalStateException("Could not fingerprint certificate", exception);
    }
  }

  private static LocalDateTime utc(java.time.Instant instant) {
    return LocalDateTime.ofInstant(instant, ZoneOffset.UTC);
  }

  private static String normalize(String serialNumber) {
    return serialNumber == null ? "" : serialNumber.trim().toUpperCase(Locale.ROOT);
  }
}
