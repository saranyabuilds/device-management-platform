package com.devicemanagement.deviceapi.pki;

import com.nimbusds.jose.JOSEException;
import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.JWSVerifier;
import com.nimbusds.jose.crypto.ECDSAVerifier;
import com.nimbusds.jose.crypto.RSASSAVerifier;
import com.nimbusds.jwt.JWTClaimsSet;
import com.nimbusds.jwt.SignedJWT;
import java.security.PublicKey;
import java.security.interfaces.ECPublicKey;
import java.security.interfaces.RSAPublicKey;
import java.text.ParseException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Date;
import java.util.Locale;
import org.springframework.stereotype.Component;

/**
 * Checks a token a device signed with the private key of its certificate (ES256, or RS256 for an
 * RSA key). Claims: {@code sub} = serial number, {@code aud} = "device-api", {@code iat} and
 * {@code exp} no further apart than the configured maximum lifetime. The device must hold a valid
 * certificate, so revoking it also stops its tokens.
 */
@Component
public class DeviceTokenVerifier {

  public static final String AUDIENCE = "device-api";
  private static final Duration CLOCK_SKEW = Duration.ofSeconds(60);

  private final DeviceCertificateService certificateService;
  private final DeviceCaProperties properties;
  private final Clock clock;

  public DeviceTokenVerifier(
      DeviceCertificateService certificateService, DeviceCaProperties properties, Clock clock) {
    this.certificateService = certificateService;
    this.properties = properties;
    this.clock = clock;
  }

  /** Returns the device's serial number, or throws InvalidDeviceTokenException. */
  public String verify(String token) {
    try {
      SignedJWT jwt = SignedJWT.parse(token);
      JWTClaimsSet claims = jwt.getJWTClaimsSet();
      String subject = claims.getSubject();
      if (subject == null || subject.isBlank()) {
        throw new InvalidDeviceTokenException("Token has no subject");
      }
      if (claims.getAudience() == null || !claims.getAudience().contains(AUDIENCE)) {
        throw new InvalidDeviceTokenException("Token is not for device-api");
      }
      checkTimes(claims.getIssueTime(), claims.getExpirationTime());

      PublicKey key =
          certificateService
              .activePublicKey(subject)
              .orElseThrow(() -> new InvalidDeviceTokenException("Device has no valid certificate"));
      if (!jwt.verify(verifierFor(jwt.getHeader().getAlgorithm(), key))) {
        throw new InvalidDeviceTokenException("Bad signature");
      }
      return subject.trim().toUpperCase(Locale.ROOT);
    } catch (ParseException exception) {
      throw new InvalidDeviceTokenException("Malformed token");
    } catch (JOSEException exception) {
      throw new InvalidDeviceTokenException("Signature cannot be checked");
    }
  }

  private void checkTimes(Date issuedAt, Date expiresAt) {
    if (issuedAt == null || expiresAt == null) {
      throw new InvalidDeviceTokenException("Token needs iat and exp");
    }
    Instant now = clock.instant();
    if (expiresAt.toInstant().plus(CLOCK_SKEW).isBefore(now)) {
      throw new InvalidDeviceTokenException("Token expired");
    }
    if (issuedAt.toInstant().minus(CLOCK_SKEW).isAfter(now)) {
      throw new InvalidDeviceTokenException("Token issued in the future");
    }
    if (Duration.between(issuedAt.toInstant(), expiresAt.toInstant())
            .compareTo(properties.deviceTokenMaxLifetime())
        > 0) {
      throw new InvalidDeviceTokenException("Token lifetime is too long");
    }
  }

  private static JWSVerifier verifierFor(JWSAlgorithm algorithm, PublicKey key)
      throws JOSEException {
    if (JWSAlgorithm.ES256.equals(algorithm) && key instanceof ECPublicKey ec) {
      return new ECDSAVerifier(ec);
    }
    if (JWSAlgorithm.RS256.equals(algorithm) && key instanceof RSAPublicKey rsa) {
      return new RSASSAVerifier(rsa);
    }
    throw new InvalidDeviceTokenException("Algorithm does not match the device key");
  }

  public static class InvalidDeviceTokenException extends RuntimeException {
    public InvalidDeviceTokenException(String message) {
      super(message);
    }
  }
}
