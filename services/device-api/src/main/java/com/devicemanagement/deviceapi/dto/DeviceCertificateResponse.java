package com.devicemanagement.deviceapi.dto;

/**
 * A newly issued device certificate, with the CA certificate the device uses to check the
 * broker's TLS certificate.
 */
public record DeviceCertificateResponse(
    DeviceCertificateMetadata certificate, String certificatePem, String caCertificatePem) {}
