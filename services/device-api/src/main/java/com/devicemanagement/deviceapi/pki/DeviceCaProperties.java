package com.devicemanagement.deviceapi.pki;

import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * Settings for the device certificate authority.
 *
 * @param keyDir private folder for the CA key and certificate; only device-api reads it
 * @param publishDir folder shared with the MQTT broker: CA certificate, revocation list and the
 *     broker's own TLS certificate and key
 * @param brokerHostnames names the broker's TLS certificate is valid for (devices check them)
 * @param crlValidity how long a published revocation list is valid; it is reissued daily
 * @param deviceTokenMaxLifetime longest lifetime accepted for a device-signed token
 */
@ConfigurationProperties(prefix = "app.devices.ca")
public record DeviceCaProperties(
    Path keyDir,
    Path publishDir,
    List<String> brokerHostnames,
    Duration crlValidity,
    Duration deviceTokenMaxLifetime) {

  public DeviceCaProperties {
    if (keyDir == null) {
      keyDir = Path.of("data", "device-ca");
    }
    if (publishDir == null) {
      publishDir = keyDir.resolve("public");
    }
    if (brokerHostnames == null || brokerHostnames.isEmpty()) {
      brokerHostnames = List.of("localhost", "mqtt");
    }
    if (crlValidity == null || crlValidity.isNegative() || crlValidity.isZero()) {
      crlValidity = Duration.ofDays(7);
    }
    if (deviceTokenMaxLifetime == null
        || deviceTokenMaxLifetime.isNegative()
        || deviceTokenMaxLifetime.isZero()) {
      deviceTokenMaxLifetime = Duration.ofMinutes(10);
    }
  }
}
