package com.devicemanagement.deviceapi.service;

import com.devicemanagement.deviceapi.config.DeviceHeartbeatProperties;
import com.devicemanagement.deviceapi.config.DeviceRegistrationProperties;
import com.devicemanagement.deviceapi.dto.DeviceCertificateMetadata;
import com.devicemanagement.deviceapi.pki.DeviceCertificateService;
import com.devicemanagement.deviceapi.dto.DeviceCreateRequest;
import com.devicemanagement.deviceapi.dto.DeviceEventResponse;
import com.devicemanagement.deviceapi.dto.DeviceFirmwareHistoryResponse;
import com.devicemanagement.deviceapi.dto.DeviceHeartbeatRequest;
import com.devicemanagement.deviceapi.dto.DeviceHeartbeatResponse;
import com.devicemanagement.deviceapi.dto.DeviceHealthIndicatorResponse;
import com.devicemanagement.deviceapi.dto.DeviceInventoryQuery;
import com.devicemanagement.deviceapi.dto.DeviceInventoryResponse;
import com.devicemanagement.deviceapi.dto.DeviceProfileResponse;
import com.devicemanagement.deviceapi.dto.DeviceProfileSummaryResponse;
import com.devicemanagement.deviceapi.dto.DeviceResponse;
import com.devicemanagement.deviceapi.exception.DeviceNotFoundException;
import com.devicemanagement.deviceapi.exception.DeviceRegistrationValidationException;
import com.devicemanagement.deviceapi.exception.DuplicateDeviceException;
import com.devicemanagement.deviceapi.persistence.DeviceEntity;
import com.devicemanagement.deviceapi.persistence.DeviceRepository;
import jakarta.persistence.criteria.Predicate;
import com.devicemanagement.deviceapi.audit.AuditTrail;
import java.security.PublicKey;
import java.time.Clock;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;
import lombok.extern.slf4j.Slf4j;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;
import org.springframework.data.jpa.domain.Specification;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.util.StringUtils;

@Slf4j
@Service
@Transactional
public class DeviceServiceImpl implements DeviceService {

  private static final String DEFAULT_STATUS = "ACTIVE";
  private static final int MAX_PAGE_SIZE = 100;
  private static final List<String> CSV_HEADERS =
      List.of(
          "deviceId",
          "serialNumber",
          "deviceModel",
          "firmwareVersion",
          "customerId",
          "status",
          "onboardingStatus",
          "connectivityStatus",
          "lastSeenAt",
          "certificateId",
          "createdAt",
          "updatedAt");
  /** Inventory order: newest registrations first, serial number as a stable tiebreaker. */
  private static final Sort INVENTORY_SORT =
      Sort.by(Sort.Order.desc("createdAt"), Sort.Order.asc("serialNumber"));

  private final DeviceRepository deviceRepository;
  private final DeviceRegistrationProperties registrationProperties;
  private final DeviceHeartbeatProperties heartbeatProperties;
  private final DeviceCertificateService certificateService;
  private final Clock clock;
  private final AuditTrail auditTrail;

  public DeviceServiceImpl(
      DeviceRepository deviceRepository,
      DeviceRegistrationProperties registrationProperties,
      DeviceHeartbeatProperties heartbeatProperties,
      DeviceCertificateService certificateService,
      AuditTrail auditTrail,
      Clock clock) {
    this.deviceRepository = deviceRepository;
    this.registrationProperties = registrationProperties;
    this.heartbeatProperties = heartbeatProperties;
    this.certificateService = certificateService;
    this.auditTrail = auditTrail;
    this.clock = clock;
  }

  @Override
  public DeviceResponse createDevice(DeviceCreateRequest request) {
    String normalizedSerialNumber = normalizeSerialNumber(request.serialNumber());
    validateSerialNumber(normalizedSerialNumber);
    // A device that already has its key pair can be given its certificate at registration.
    PublicKey publicKey =
        StringUtils.hasText(request.publicKeyPem())
            ? DeviceCertificateService.parsePublicKey(request.publicKeyPem())
            : null;

    log.debug("Registering device with serialNumber={}", normalizedSerialNumber);

    if (deviceRepository.findBySerialNumber(normalizedSerialNumber).isPresent()) {
      throw duplicateDevice(normalizedSerialNumber);
    }

    LocalDateTime now = now();
    String deviceId = UUID.randomUUID().toString();
    DeviceEntity device = new DeviceEntity();
    device.setId(deviceId);
    device.setSerialNumber(normalizedSerialNumber);
    device.setDeviceModel(request.deviceModel());
    device.setFirmwareVersion(request.firmwareVersion());
    device.setCustomerId(request.customerId());
    device.setLocation(request.location());
    device.setStatus(DEFAULT_STATUS);
    device.setRegistrationStatus(DeviceRegistrationStatus.REGISTERED.name());
    device.setOnboardingStatus(DeviceOnboardingStatus.PENDING_ACTIVATION.name());
    device.setConnectivityStatus(DeviceConnectivityStatus.UNKNOWN.name());
    device.setLastSeenAt(null);
    device.setCreatedAt(now);
    device.setUpdatedAt(now);
    if (publicKey != null) {
      certificateService.applyNewCertificate(device, publicKey);
    }

    try {
      // Flush now so a concurrent registration of the same serial number surfaces here
      // (unique constraint) as a 409 rather than as a failure at commit time.
      deviceRepository.saveAndFlush(device);
    } catch (DataIntegrityViolationException exception) {
      throw duplicateDevice(normalizedSerialNumber);
    }

    DeviceResponse response = toResponse(device);
    Map<String, Object> details = new LinkedHashMap<>();
    details.put("model", device.getDeviceModel());
    details.put("firmwareVersion", device.getFirmwareVersion());
    details.put("customerId", device.getCustomerId());
    details.put("withCertificate", publicKey != null);
    auditTrail.record(
        new AuditTrail.Event(
            AuditTrail.SOURCE_DEVICE, "REGISTERED", "device", normalizedSerialNumber,
            normalizedSerialNumber, details));
    log.info(
        "Device registered successfully with serialNumber={} certificateId={}",
        normalizedSerialNumber,
        response.certificate() == null ? "none" : response.certificate().certificateId());
    return response;
  }

  @Override
  @Transactional(readOnly = true)
  public DeviceResponse getDeviceBySerialNumber(String serialNumber) {
    String normalizedSerialNumber = normalizeSerialNumber(serialNumber);
    log.debug("Looking up device with serialNumber={}", normalizedSerialNumber);

    return deviceRepository
        .findBySerialNumber(normalizedSerialNumber)
        .map(this::toResponse)
        .orElseThrow(
            () -> {
              log.warn("Device not found for serialNumber={}", normalizedSerialNumber);
              return new DeviceNotFoundException(normalizedSerialNumber);
            });
  }

  @Override
  public DeviceProfileResponse getDeviceProfile(String serialNumber) {
    markTimedOutDevicesOffline();
    DeviceResponse device = getDeviceBySerialNumber(serialNumber);

    return new DeviceProfileResponse(
        profileSummary(device),
        device.lastSeenAt(),
        healthIndicators(device),
        firmwareHistory(device),
        eventTimeline(device));
  }

  @Override
  public DeviceHeartbeatResponse ingestHeartbeat(String serialNumber, DeviceHeartbeatRequest request) {
    String normalizedSerialNumber = normalizeSerialNumber(serialNumber);
    LocalDateTime heartbeatAt = utcDateTime(request.timestamp());
    log.info("Heartbeat received for serialNumber={} timestamp={}", normalizedSerialNumber, heartbeatAt);

    DeviceEntity device =
        deviceRepository
            .findBySerialNumberForUpdate(normalizedSerialNumber)
            .orElseThrow(
                () -> {
                  log.warn("Heartbeat rejected for unknown serialNumber={}", normalizedSerialNumber);
                  return new DeviceNotFoundException(normalizedSerialNumber);
                });

    // Ignore out-of-order heartbeats older than the latest one already recorded.
    boolean accepted = device.getLastSeenAt() == null || !heartbeatAt.isBefore(device.getLastSeenAt());
    if (accepted) {
      if (StringUtils.hasText(request.firmwareVersion())) {
        device.setFirmwareVersion(request.firmwareVersion());
      }
      if (StringUtils.hasText(request.status())) {
        device.setStatus(request.status());
      }
      device.setLastSeenAt(heartbeatAt);
      device.setConnectivityStatus(DeviceConnectivityStatus.ONLINE.name());
      device.setUpdatedAt(now());
    }

    return new DeviceHeartbeatResponse(
        device.getSerialNumber(), device.getLastSeenAt(), device.getConnectivityStatus(), accepted);
  }

  @Override
  public int markTimedOutDevicesOffline() {
    LocalDateTime now = now();
    LocalDateTime timeoutCutoff = now.minus(heartbeatProperties.timeout());
    String online = DeviceConnectivityStatus.ONLINE.name();

    List<String> timedOut = deviceRepository.findSerialNumbersLastSeenBefore(online, timeoutCutoff);
    if (timedOut.isEmpty()) {
      return 0;
    }
    timedOut.forEach(
        serialNumber -> log.info("Device heartbeat timed out for serialNumber={}", serialNumber));

    // Single conditional UPDATE: a heartbeat that lands between the query above and this
    // statement keeps its device ONLINE because the predicate is re-evaluated per row.
    return deviceRepository.updateConnectivityForDevicesLastSeenBefore(
        online, timeoutCutoff, DeviceConnectivityStatus.OFFLINE.name(), now);
  }

  @Override
  public DeviceInventoryResponse getDevices(DeviceInventoryQuery query) {
    markTimedOutDevicesOffline();
    int page = normalizedPage(query.page());
    int size = normalizedSize(query.size());
    Page<DeviceEntity> result =
        deviceRepository.findAll(inventoryFilter(query), PageRequest.of(page, size, INVENTORY_SORT));
    List<DeviceResponse> items = result.getContent().stream().map(this::toResponse).toList();

    return new DeviceInventoryResponse(
        items, page, size, result.getTotalElements(), result.getTotalPages());
  }

  @Override
  public String exportDevicesCsv(DeviceInventoryQuery query) {
    markTimedOutDevicesOffline();
    List<DeviceResponse> filtered =
        deviceRepository.findAll(inventoryFilter(query), INVENTORY_SORT).stream()
            .map(this::toResponse)
            .toList();
    StringBuilder csv = new StringBuilder(String.join(",", CSV_HEADERS)).append('\n');

    for (DeviceResponse device : filtered) {
      List<String> row =
          List.of(
              value(device.id()),
              value(device.serialNumber()),
              value(device.deviceModel()),
              value(device.firmwareVersion()),
              value(device.customerId()),
              value(device.status()),
              value(device.onboardingStatus()),
              value(device.connectivityStatus()),
              value(device.lastSeenAt()),
              value(device.certificate() == null ? null : device.certificate().certificateId()),
              value(device.createdAt()),
              value(device.updatedAt()));
      csv.append(String.join(",", row)).append('\n');
    }

    return csv.toString();
  }

  private String normalizeSerialNumber(String serialNumber) {
    return serialNumber == null ? "" : serialNumber.trim().toUpperCase(Locale.ROOT);
  }

  /**
   * Inventory filters, evaluated in the database: serial number is a substring match
   * (serials are stored upper-cased), firmware version and status are case-insensitive
   * exact matches.
   */
  private Specification<DeviceEntity> inventoryFilter(DeviceInventoryQuery query) {
    String serialNumber = normalizeSerialNumber(query.serialNumber());
    String firmwareVersion = normalizedFilter(query.firmwareVersion());
    String status = normalizedFilter(query.status());

    return (root, criteriaQuery, cb) -> {
      List<Predicate> predicates = new ArrayList<>();
      if (!serialNumber.isBlank()) {
        predicates.add(
            cb.like(root.get("serialNumber"), "%" + escapeLikePattern(serialNumber) + "%", '\\'));
      }
      if (!firmwareVersion.isBlank()) {
        predicates.add(cb.equal(cb.upper(cb.trim(root.get("firmwareVersion"))), firmwareVersion));
      }
      if (!status.isBlank()) {
        predicates.add(cb.equal(cb.upper(cb.trim(root.get("status"))), status));
      }
      return cb.and(predicates.toArray(Predicate[]::new));
    };
  }

  private static String escapeLikePattern(String value) {
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_");
  }

  private List<DeviceHealthIndicatorResponse> healthIndicators(DeviceResponse device) {
    boolean online = DeviceConnectivityStatus.ONLINE.name().equals(device.connectivityStatus());
    return List.of(
        new DeviceHealthIndicatorResponse(
            "Connectivity",
            online
                ? "HEALTHY"
                : DeviceConnectivityStatus.OFFLINE.name().equals(device.connectivityStatus())
                    ? "CRITICAL"
                    : "UNKNOWN",
            device.lastSeenAt() == null
                ? "No heartbeat observed"
                : "Connectivity state is " + device.connectivityStatus()),
        new DeviceHealthIndicatorResponse(
            "Firmware Compliance",
            StringUtils.hasText(device.firmwareVersion()) ? "HEALTHY" : "WARNING",
            StringUtils.hasText(device.firmwareVersion())
                ? "Firmware version is reported"
                : "Firmware version is missing"),
        new DeviceHealthIndicatorResponse(
            "Certificate",
            "ISSUED".equals(normalizedFilter(device.certificate() == null ? null : device.certificate().status()))
                ? "HEALTHY"
                : "CRITICAL",
            device.certificate() == null
                ? "No certificate issued; the device cannot connect to the broker"
                : "Certificate status is " + device.certificate().status()),
        new DeviceHealthIndicatorResponse(
            "Onboarding",
            "ACTIVE".equals(normalizedFilter(device.onboardingStatus()))
                    || "PENDING_ACTIVATION".equals(normalizedFilter(device.onboardingStatus()))
                ? "WARNING"
                : "UNKNOWN",
            "Onboarding status is " + device.onboardingStatus()),
        new DeviceHealthIndicatorResponse(
            "Recent Errors", "HEALTHY", "No recent critical errors recorded"));
  }

  private List<DeviceFirmwareHistoryResponse> firmwareHistory(DeviceResponse device) {
    return List.of(
        new DeviceFirmwareHistoryResponse(
            device.firmwareVersion(), device.updatedAt(), "REGISTRATION", "SUCCESS", null));
  }

  private List<DeviceEventResponse> eventTimeline(DeviceResponse device) {
    List<DeviceEventResponse> events = new ArrayList<>();
    if (device.lastSeenAt() != null) {
      events.add(
          new DeviceEventResponse(
              device.lastSeenAt(),
              "HEARTBEAT",
              "INFO",
              "device-api",
              "Device heartbeat observed",
              null,
              null));
    }
    if (device.certificate() != null && device.certificate().issuedAt() != null) {
      events.add(
          new DeviceEventResponse(
              device.certificate().issuedAt(),
              "CERTIFICATE_ISSUED",
              "INFO",
              "device-api",
              "Device certificate issued",
              null,
              null));
    }
    events.addAll(
        List.of(
            new DeviceEventResponse(
                device.createdAt(),
                "DEVICE_REGISTERED",
                "INFO",
                "device-api",
                "Device registered for customer " + device.customerId(),
                null,
                null)));
    return events.stream()
        .sorted(Comparator.comparing(DeviceEventResponse::timestamp, Comparator.reverseOrder()))
        .toList();
  }

  private DeviceProfileSummaryResponse profileSummary(DeviceResponse device) {
    return new DeviceProfileSummaryResponse(
        device.id(),
        device.serialNumber(),
        device.deviceModel(),
        device.firmwareVersion(),
        device.customerId(),
        device.status(),
        device.registrationStatus(),
        device.onboardingStatus(),
        device.certificate() == null ? "UNKNOWN" : device.certificate().status(),
        device.connectivityStatus(),
        device.createdAt(),
        device.updatedAt());
  }

  private LocalDateTime utcDateTime(Instant instant) {
    return databasePrecision(LocalDateTime.ofInstant(instant, ZoneOffset.UTC));
  }

  private DeviceResponse toResponse(DeviceEntity device) {
    return DeviceResponse.builder()
        .id(device.getId())
        .serialNumber(device.getSerialNumber())
        .deviceModel(device.getDeviceModel())
        .firmwareVersion(device.getFirmwareVersion())
        .customerId(device.getCustomerId())
        .location(device.getLocation())
        .status(device.getStatus())
        .registrationStatus(device.getRegistrationStatus())
        .onboardingStatus(device.getOnboardingStatus())
        .certificate(certificateOf(device))
        .lastSeenAt(device.getLastSeenAt())
        .connectivityStatus(device.getConnectivityStatus())
        .createdAt(device.getCreatedAt())
        .updatedAt(device.getUpdatedAt())
        .build();
  }

  private DeviceCertificateMetadata certificateOf(DeviceEntity device) {
    if (device.getCertificateId() == null) {
      return null;
    }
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

  private DuplicateDeviceException duplicateDevice(String serialNumber) {
    log.warn("Duplicate device registration attempt for serialNumber={}", serialNumber);
    return new DuplicateDeviceException(serialNumber);
  }

  /** Current time at the precision Postgres stores, so responses match later reads. */
  private LocalDateTime now() {
    return databasePrecision(LocalDateTime.now(clock));
  }

  private static LocalDateTime databasePrecision(LocalDateTime value) {
    return value == null ? null : value.truncatedTo(ChronoUnit.MICROS);
  }

  private String normalizedFilter(String value) {
    return value == null ? "" : value.trim().toUpperCase(Locale.ROOT);
  }

  private int normalizedPage(int page) {
    return Math.max(page, 0);
  }

  private int normalizedSize(int size) {
    if (size <= 0) {
      return 20;
    }
    return Math.min(size, MAX_PAGE_SIZE);
  }

  private String value(Object value) {
    if (value == null) {
      return "";
    }

    String text = String.valueOf(value);
    if (text.contains(",") || text.contains("\"") || text.contains("\n") || text.contains("\r")) {
      return "\"" + text.replace("\"", "\"\"") + "\"";
    }
    return text;
  }

  private void validateSerialNumber(String serialNumber) {
    DeviceRegistrationProperties.SerialNumberPolicy policy = registrationProperties.serialNumber();
    List<DeviceRegistrationValidationException.FieldViolation> violations = new ArrayList<>();

    if (!StringUtils.hasText(serialNumber)) {
      violations.add(
          new DeviceRegistrationValidationException.FieldViolation(
              "serialNumber", "serialNumber is required"));
    } else {
      if (serialNumber.length() < policy.minLength()) {
        violations.add(
            new DeviceRegistrationValidationException.FieldViolation(
                "serialNumber",
                "serialNumber must be at least " + policy.minLength() + " characters"));
      }
      if (serialNumber.length() > policy.maxLength()) {
        violations.add(
            new DeviceRegistrationValidationException.FieldViolation(
                "serialNumber",
                "serialNumber must be at most " + policy.maxLength() + " characters"));
      }
      if (!Pattern.matches(policy.allowedPattern(), serialNumber)) {
        violations.add(
            new DeviceRegistrationValidationException.FieldViolation(
                "serialNumber",
                "serialNumber contains unsupported characters or format"));
      }
    }

    if (!violations.isEmpty()) {
      throw new DeviceRegistrationValidationException(violations);
    }
  }
}
