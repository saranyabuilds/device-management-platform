package com.devicemanagement.deviceapi.pki;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.devicemanagement.deviceapi.TestKeys;
import com.devicemanagement.deviceapi.config.DeviceRegistrationProperties;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.security.Signature;
import java.security.cert.X509Certificate;
import java.time.Clock;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** The CA with its key in Cloud KMS, against a fake KMS and metadata server. */
class CloudKmsCaKeyStoreTest {

  private static final String KEY_VERSION =
      "projects/demo/locations/us-central1/keyRings/dmp/cryptoKeys/device-ca/cryptoKeyVersions/1";
  private static final ObjectMapper JSON = new ObjectMapper();

  @TempDir Path dir;

  private HttpServer server;
  private KeyPair kmsKey = TestKeys.ecKeyPair();
  private boolean corruptSignatureChecksum;
  private int signStatus = 200;
  private final AtomicInteger tokenRequests = new AtomicInteger();
  private final AtomicInteger signRequests = new AtomicInteger();

  @BeforeEach
  void startFakeGoogle() throws IOException {
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/", this::handle);
    server.start();
  }

  @AfterEach
  void stop() {
    server.stop(0);
  }

  @Test
  void createsTheCaWithTheKmsKeyAndSignsEverythingThroughKms() throws Exception {
    DeviceCertificateAuthority authority = start();

    assertThat(authority.caCertificate().getPublicKey().getEncoded())
        .isEqualTo(kmsKey.getPublic().getEncoded());
    X509Certificate device =
        authority.issueDeviceCertificate("SN-KMS-1", TestKeys.ecKeyPair().getPublic());
    device.verify(kmsKey.getPublic());
    authority.publishRevocationList(List.of());
    assertThat(dir.resolve("ca/ca.key")).as("no key file is written").doesNotExist();
    assertThat(signRequests.get()).isGreaterThanOrEqualTo(3); // CA, broker, device, CRL
    assertThat(tokenRequests.get()).as("the access token is reused").isEqualTo(1);
  }

  @Test
  void keepsAnExistingCaWhoseKeyWasImportedIntoKms() throws Exception {
    // A CA started with a file key...
    DeviceCertificateAuthority before =
        new DeviceCertificateAuthority(properties(), new DeviceRegistrationProperties(null, null), Clock.systemUTC());
    before.initialize();
    // ...whose key is then imported into KMS and removed from the server.
    kmsKey = new KeyPair(before.caCertificate().getPublicKey(), privateKeyFrom(dir.resolve("ca/ca.key")));
    Files.delete(dir.resolve("ca/ca.key"));

    DeviceCertificateAuthority after = start();

    assertThat(after.caCertificatePem()).isEqualTo(before.caCertificatePem());
    after.issueDeviceCertificate("SN-KMS-2", TestKeys.ecKeyPair().getPublic())
        .verify(before.caCertificate().getPublicKey());
  }

  @Test
  void refusesAKmsKeyThatIsNotTheCasKey() throws Exception {
    new DeviceCertificateAuthority(properties(), new DeviceRegistrationProperties(null, null), Clock.systemUTC())
        .initialize();

    assertThatThrownBy(this::start)
        .isInstanceOf(IllegalStateException.class)
        .hasMessageContaining("does not belong to Cloud KMS key " + KEY_VERSION);
  }

  @Test
  void refusesASignatureWhoseChecksumDoesNotMatch() {
    corruptSignatureChecksum = true;

    assertThatThrownBy(this::start).hasStackTraceContaining("signature failed its checksum");
  }

  @Test
  void stopsAtStartupWhenTheServiceAccountMayNotSign() {
    signStatus = 403;

    assertThatThrownBy(this::start).hasStackTraceContaining("answered 403");
  }

  @Test
  void acceptsOnlyAFullKeyVersionName() {
    assertThatThrownBy(() -> new CloudKmsCaKeyStore(client(), "projects/demo/cryptoKeys/device-ca"))
        .isInstanceOf(IllegalArgumentException.class);
  }

  private DeviceCertificateAuthority start() {
    DeviceCertificateAuthority authority =
        new DeviceCertificateAuthority(
            properties(),
            new DeviceRegistrationProperties(null, null),
            Clock.systemUTC(),
            new CloudKmsCaKeyStore(client(), KEY_VERSION));
    authority.initialize();
    return authority;
  }

  private DeviceCaProperties properties() {
    return new DeviceCaProperties(dir.resolve("ca"), dir.resolve("public"), List.of("mqtt"), null, null);
  }

  private CloudKmsClient client() {
    URI base = URI.create("http://127.0.0.1:" + server.getAddress().getPort());
    return new CloudKmsClient(base, base, Clock.systemUTC());
  }

  private void handle(HttpExchange exchange) throws IOException {
    String path = exchange.getRequestURI().getPath();
    try {
      if (path.equals("/computeMetadata/v1/instance/service-accounts/default/token")) {
        if (!"Google".equals(exchange.getRequestHeaders().getFirst("Metadata-Flavor"))) {
          reply(exchange, 403, Map.of());
          return;
        }
        tokenRequests.incrementAndGet();
        reply(exchange, 200, Map.of("access_token", "test-token", "expires_in", 3599));
        return;
      }
      if (!"Bearer test-token".equals(exchange.getRequestHeaders().getFirst("Authorization"))) {
        reply(exchange, 401, Map.of("error", Map.of("message", "no token")));
        return;
      }
      if (path.equals("/v1/" + KEY_VERSION + "/publicKey")) {
        String pem = DeviceCertificateAuthority.pem(kmsKey.getPublic());
        reply(
            exchange,
            200,
            Map.of(
                "pem", pem,
                "algorithm", CloudKmsClient.EC_P256_SHA256,
                "pemCrc32c", Long.toString(CloudKmsClient.crc32c(pem.getBytes(StandardCharsets.UTF_8)))));
        return;
      }
      if (path.equals("/v1/" + KEY_VERSION + ":asymmetricSign")) {
        signRequests.incrementAndGet();
        if (signStatus != 200) {
          reply(exchange, signStatus, Map.of("error", Map.of("status", "PERMISSION_DENIED")));
          return;
        }
        JsonNode request = JSON.readTree(exchange.getRequestBody());
        byte[] digest = Base64.getDecoder().decode(request.path("digest").path("sha256").asText());
        boolean digestIntact = CloudKmsClient.crc32c(digest) == request.path("digestCrc32c").asLong();
        Signature signer = Signature.getInstance("NONEwithECDSA");
        signer.initSign(kmsKey.getPrivate());
        signer.update(digest);
        byte[] signature = signer.sign();
        long checksum = CloudKmsClient.crc32c(signature) + (corruptSignatureChecksum ? 1 : 0);
        reply(
            exchange,
            200,
            Map.of(
                "signature", Base64.getEncoder().encodeToString(signature),
                "signatureCrc32c", Long.toString(checksum),
                "verifiedDigestCrc32c", digestIntact,
                "name", KEY_VERSION));
        return;
      }
      reply(exchange, 404, Map.of());
    } catch (Exception exception) {
      reply(exchange, 500, Map.of("error", exception.toString()));
    }
  }

  private static void reply(HttpExchange exchange, int status, Map<String, ?> body) throws IOException {
    byte[] bytes = JSON.writeValueAsBytes(body);
    exchange.getResponseHeaders().add("Content-Type", "application/json");
    exchange.sendResponseHeaders(status, bytes.length);
    exchange.getResponseBody().write(bytes);
    exchange.close();
  }

  private static java.security.PrivateKey privateKeyFrom(Path pemFile) throws Exception {
    try (var parser = new org.bouncycastle.openssl.PEMParser(new java.io.StringReader(Files.readString(pemFile)))) {
      return new org.bouncycastle.openssl.jcajce.JcaPEMKeyConverter()
          .getPrivateKey((org.bouncycastle.asn1.pkcs.PrivateKeyInfo) parser.readObject());
    }
  }
}
