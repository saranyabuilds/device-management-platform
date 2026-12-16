package com.devicemanagement.deviceapi.pki;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.devicemanagement.deviceapi.TestKeys;
import com.devicemanagement.deviceapi.config.DeviceRegistrationProperties;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.PosixFilePermission;
import java.security.cert.X509Certificate;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class DeviceCertificateAuthorityTest {

  @TempDir Path dir;

  private DeviceCertificateAuthority start() {
    DeviceCertificateAuthority authority =
        new DeviceCertificateAuthority(
            new DeviceCaProperties(dir.resolve("ca"), dir.resolve("public"), List.of("mqtt"), null, null),
            new DeviceRegistrationProperties(null, null),
            Clock.systemUTC());
    authority.initialize();
    return authority;
  }

  @Test
  void keepsTheSameCaAndBrokerCertificateAcrossRestarts() throws Exception {
    DeviceCertificateAuthority first = start();
    String brokerCertificate = Files.readString(dir.resolve("public/broker.crt"));

    DeviceCertificateAuthority second = start();
    assertThat(second.caCertificatePem()).isEqualTo(first.caCertificatePem());
    assertThat(Files.readString(dir.resolve("public/broker.crt"))).isEqualTo(brokerCertificate);

    // The reloaded key still signs certificates the original CA certificate verifies.
    X509Certificate device = second.issueDeviceCertificate("SN-RESTART", TestKeys.ecKeyPair().getPublic());
    device.verify(first.caCertificate().getPublicKey());
  }

  @Test
  void writesPrivateKeysAsPkcs8WithTheCaKeyReadableOnlyByItsOwner() throws Exception {
    start();
    // PKCS#8 keeps the curve; OpenSSL (and so the broker) cannot load a key without it.
    assertThat(Files.readString(dir.resolve("public/broker.key"))).startsWith("-----BEGIN PRIVATE KEY-----");
    assertThat(Files.readString(dir.resolve("ca/ca.key"))).startsWith("-----BEGIN PRIVATE KEY-----");
    assertThat(Files.getPosixFilePermissions(dir.resolve("ca/ca.key")))
        .containsExactlyInAnyOrder(PosixFilePermission.OWNER_READ, PosixFilePermission.OWNER_WRITE);
  }

  @Test
  void reissuesTheBrokerCertificateWhenItsHostnamesChange() throws Exception {
    start();
    String before = Files.readString(dir.resolve("public/broker.crt"));
    new DeviceCertificateAuthority(
            new DeviceCaProperties(dir.resolve("ca"), dir.resolve("public"), List.of("mqtt", "broker.example"), null, null),
            new DeviceRegistrationProperties(null, null),
            Clock.systemUTC())
        .initialize();
    assertThat(Files.readString(dir.resolve("public/broker.crt"))).isNotEqualTo(before);
  }

  @Test
  void rewritesTheRevocationListOnlyWhenItChangesOrIsHalfWayToExpiry() throws Exception {
    MutableClock clock = new MutableClock(Instant.parse("2026-12-01T00:00:00Z"));
    DeviceCertificateAuthority authority =
        new DeviceCertificateAuthority(
            new DeviceCaProperties(dir.resolve("ca"), dir.resolve("public"), List.of("mqtt"), Duration.ofDays(8), null),
            new DeviceRegistrationProperties(null, null),
            clock);
    authority.initialize();
    Path crl = dir.resolve("public/crl.pem");
    List<DeviceCertificateAuthority.RevokedCertificate> none = List.of();
    var one =
        List.of(new DeviceCertificateAuthority.RevokedCertificate("abc123", clock.instant(), false));

    authority.publishRevocationList(none);
    String first = Files.readString(crl);

    clock.set(Instant.parse("2026-12-03T00:00:00Z"));
    authority.publishRevocationList(none);
    assertThat(Files.readString(crl)).as("unchanged and fresh: not rewritten").isEqualTo(first);

    authority.publishRevocationList(one);
    String second = Files.readString(crl);
    assertThat(second).as("a new revocation is published at once").isNotEqualTo(first);

    clock.set(Instant.parse("2026-12-07T01:00:00Z"));
    authority.publishRevocationList(one);
    assertThat(Files.readString(crl)).as("past half its validity: renewed").isNotEqualTo(second);
  }

  @Test
  void refusesToStartANewCaWhenTheCertificateIsThereButTheKeyIsNot() throws Exception {
    start();
    Files.delete(dir.resolve("ca/ca.key"));

    assertThatThrownBy(this::start)
        .isInstanceOf(IllegalStateException.class)
        .hasMessageContaining("its key is missing");
  }

  @Test
  void refusesAKeyThatDoesNotBelongToTheCaCertificate() throws Exception {
    start();
    Path other = dir.resolve("other");
    new DeviceCertificateAuthority(
            new DeviceCaProperties(other.resolve("ca"), other.resolve("public"), List.of("mqtt"), null, null),
            new DeviceRegistrationProperties(null, null),
            Clock.systemUTC())
        .initialize();
    Files.copy(other.resolve("ca/ca.key"), dir.resolve("ca/ca.key"), StandardCopyOption.REPLACE_EXISTING);

    assertThatThrownBy(this::start)
        .isInstanceOf(IllegalStateException.class)
        .hasMessageContaining("does not belong to");
  }

  @Test
  void listsDevicesToDisconnectAndForgetsRequestsAfterAnHour() throws Exception {
    MutableClock clock = new MutableClock(Instant.parse("2026-12-01T00:00:00Z"));
    DeviceCertificateAuthority authority =
        new DeviceCertificateAuthority(
            new DeviceCaProperties(dir.resolve("ca"), dir.resolve("public"), List.of("mqtt"), null, null),
            new DeviceRegistrationProperties(null, null),
            clock);
    authority.initialize();
    Path file = dir.resolve("public/disconnect.txt");

    authority.requestDisconnect(List.of("SN-OLD"));
    clock.set(Instant.parse("2026-12-01T00:30:00Z"));
    authority.requestDisconnect(List.of("SN-A", "SN-B"));
    assertThat(Files.readAllLines(file))
        .containsExactly(
            Instant.parse("2026-12-01T00:00:00Z").toEpochMilli() + " SN-OLD",
            clock.millis() + " SN-A",
            clock.millis() + " SN-B");

    clock.set(Instant.parse("2026-12-01T01:15:00Z"));
    authority.requestDisconnect(List.of("SN-C"));
    assertThat(Files.readAllLines(file))
        .extracting(line -> line.split(" ")[1])
        .containsExactly("SN-A", "SN-B", "SN-C");
  }

  private static final class MutableClock extends Clock {
    private Instant instant;

    MutableClock(Instant instant) {
      this.instant = instant;
    }

    void set(Instant instant) {
      this.instant = instant;
    }

    @Override
    public java.time.ZoneId getZone() {
      return java.time.ZoneOffset.UTC;
    }

    @Override
    public Clock withZone(java.time.ZoneId zone) {
      return this;
    }

    @Override
    public Instant instant() {
      return instant;
    }
  }
}
