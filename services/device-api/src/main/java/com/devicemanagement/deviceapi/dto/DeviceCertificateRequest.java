package com.devicemanagement.deviceapi.dto;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;

/** The device's public key (PEM, "BEGIN PUBLIC KEY"). The private key never leaves the device. */
public record DeviceCertificateRequest(
    @NotBlank(message = "publicKeyPem is required")
        @Size(max = 4096, message = "publicKeyPem must be at most 4096 characters")
        String publicKeyPem) {}
