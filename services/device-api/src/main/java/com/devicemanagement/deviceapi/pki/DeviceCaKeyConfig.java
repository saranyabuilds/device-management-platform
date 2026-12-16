package com.devicemanagement.deviceapi.pki;

import java.time.Clock;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/** Chooses where the device CA key is kept: Cloud KMS when a key version is set, else a file. */
@Slf4j
@Configuration
@EnableConfigurationProperties(DeviceCaKmsProperties.class)
public class DeviceCaKeyConfig {

  @Bean
  CaKeyStore caKeyStore(DeviceCaProperties properties, DeviceCaKmsProperties kms, Clock clock) {
    if (kms.enabled()) {
      return new CloudKmsCaKeyStore(
          new CloudKmsClient(kms.endpoint(), kms.metadataEndpoint(), clock), kms.keyVersion().trim());
    }
    log.warn(
        "The device CA key is a file in {}. Set DEVICE_CA_KMS_KEY to keep it in Cloud KMS instead.",
        properties.keyDir());
    return new FileCaKeyStore(properties.keyDir());
  }
}
