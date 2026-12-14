package com.devicemanagement.deviceapi;

import com.devicemanagement.deviceapi.pki.DeviceCertificateAuthority;
import java.security.GeneralSecurityException;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.spec.ECGenParameterSpec;

/** Device key pairs for tests. */
public final class TestKeys {

  private TestKeys() {}

  public static KeyPair ecKeyPair() {
    try {
      KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
      generator.initialize(new ECGenParameterSpec("secp256r1"));
      return generator.generateKeyPair();
    } catch (GeneralSecurityException exception) {
      throw new IllegalStateException(exception);
    }
  }

  public static String publicKeyPem() {
    return DeviceCertificateAuthority.pem(ecKeyPair().getPublic());
  }
}
