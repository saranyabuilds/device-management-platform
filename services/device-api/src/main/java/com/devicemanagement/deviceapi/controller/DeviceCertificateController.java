package com.devicemanagement.deviceapi.controller;

import com.devicemanagement.deviceapi.dto.DeviceCertificateMetadata;
import com.devicemanagement.deviceapi.dto.DeviceCertificateRequest;
import com.devicemanagement.deviceapi.dto.DeviceCertificateResponse;
import com.devicemanagement.deviceapi.pki.DeviceCertificateAuthority;
import com.devicemanagement.deviceapi.pki.DeviceCertificateService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import jakarta.validation.Valid;
import lombok.RequiredArgsConstructor;
import org.springframework.http.HttpStatus;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequiredArgsConstructor
@RequestMapping("/api/v1/devices")
@Tag(name = "Device certificates", description = "X.509 client certificates devices use for MQTT")
public class DeviceCertificateController {

  private final DeviceCertificateService certificateService;
  private final DeviceCertificateAuthority authority;

  @PostMapping("/{serialNumber}/certificate")
  @ResponseStatus(HttpStatus.CREATED)
  @PreAuthorize("hasAuthority('DEVICE_WRITE')")
  @Operation(
      summary = "Issue device certificate",
      description =
          "Signs a client certificate (CN = serial number) for the device's public key."
              + " Any previous certificate of the device is revoked.")
  public DeviceCertificateResponse issue(
      @PathVariable String serialNumber, @Valid @RequestBody DeviceCertificateRequest request) {
    return certificateService.issue(serialNumber, request.publicKeyPem());
  }

  @DeleteMapping("/{serialNumber}/certificate")
  @PreAuthorize("hasAuthority('DEVICE_WRITE')")
  @Operation(
      summary = "Revoke device certificate",
      description = "The broker refuses the certificate from its next connection attempt.")
  public DeviceCertificateMetadata revoke(@PathVariable String serialNumber) {
    return certificateService.revoke(serialNumber);
  }

  @GetMapping(value = "/ca", produces = "application/x-pem-file")
  @Operation(
      summary = "Device CA certificate",
      description = "Public. Devices use it to check the broker's TLS certificate.")
  public String caCertificate() {
    return authority.caCertificatePem();
  }
}
