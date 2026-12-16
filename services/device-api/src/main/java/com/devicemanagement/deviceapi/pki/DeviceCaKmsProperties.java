package com.devicemanagement.deviceapi.pki;

import java.net.URI;
import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * Cloud KMS settings for the device CA key.
 *
 * @param keyVersion the KMS key version that holds the CA key
 *     (projects/…/cryptoKeys/…/cryptoKeyVersions/n); empty keeps the key in a file
 * @param endpoint the Cloud KMS API
 * @param metadataEndpoint where access tokens for the server's service account come from
 */
@ConfigurationProperties(prefix = "app.devices.ca.kms")
public record DeviceCaKmsProperties(String keyVersion, URI endpoint, URI metadataEndpoint) {

  public DeviceCaKmsProperties {
    if (endpoint == null) {
      endpoint = URI.create("https://cloudkms.googleapis.com");
    }
    if (metadataEndpoint == null) {
      metadataEndpoint = URI.create("http://169.254.169.254");
    }
  }

  public boolean enabled() {
    return keyVersion != null && !keyVersion.isBlank();
  }
}
