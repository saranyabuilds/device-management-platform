package com.devicemanagement.deviceapi.pki;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.io.StringReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.PublicKey;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.Map;
import java.util.zip.CRC32C;
import org.bouncycastle.asn1.x509.SubjectPublicKeyInfo;
import org.bouncycastle.openssl.PEMParser;
import org.bouncycastle.openssl.jcajce.JcaPEMKeyConverter;

/**
 * The two Cloud KMS calls the device CA needs, over the REST API: read a key version's public key,
 * and sign a SHA-256 digest with it. The private key never leaves KMS.
 *
 * <p>It authenticates as the server's service account, with access tokens from the metadata
 * server (Compute Engine, GKE, Cloud Run). Requests and responses carry CRC32C checksums, as
 * Google recommends, so a corrupted digest or signature is refused rather than used.
 */
public class CloudKmsClient {

  static final String EC_P256_SHA256 = "EC_SIGN_P256_SHA256";

  private static final ObjectMapper JSON = new ObjectMapper();
  private static final int ATTEMPTS = 3;

  private final URI endpoint;
  private final URI metadataEndpoint;
  private final HttpClient http;
  private final Clock clock;

  private String accessToken;
  private Instant accessTokenExpiresAt = Instant.EPOCH;

  public CloudKmsClient(URI endpoint, URI metadataEndpoint, Clock clock) {
    this.endpoint = endpoint;
    this.metadataEndpoint = metadataEndpoint;
    this.clock = clock;
    this.http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
  }

  /** The key version's public key; it must be an EC P-256 signing key. */
  public PublicKey publicKey(String keyVersion) throws IOException {
    JsonNode response = call("GET", "/v1/" + keyVersion + "/publicKey", null);
    String algorithm = response.path("algorithm").asText();
    if (!EC_P256_SHA256.equals(algorithm)) {
      throw new IOException(
          "Cloud KMS key " + keyVersion + " is " + algorithm + "; the device CA needs " + EC_P256_SHA256);
    }
    String pem = response.path("pem").asText();
    if (response.has("pemCrc32c") && crc32c(pem.getBytes(StandardCharsets.UTF_8)) != response.get("pemCrc32c").asLong()) {
      throw new IOException("Cloud KMS public key failed its checksum");
    }
    try (PEMParser parser = new PEMParser(new StringReader(pem))) {
      return new JcaPEMKeyConverter().getPublicKey((SubjectPublicKeyInfo) parser.readObject());
    }
  }

  /** An ECDSA signature (DER) over this SHA-256 digest. */
  public byte[] signDigest(String keyVersion, byte[] sha256) throws IOException {
    long digestCrc = crc32c(sha256);
    JsonNode response =
        call(
            "POST",
            "/v1/" + keyVersion + ":asymmetricSign",
            Map.of(
                "digest", Map.of("sha256", Base64.getEncoder().encodeToString(sha256)),
                "digestCrc32c", Long.toString(digestCrc)));
    if (!response.path("verifiedDigestCrc32c").asBoolean(false)) {
      throw new IOException("Cloud KMS did not confirm the digest checksum");
    }
    byte[] signature = Base64.getDecoder().decode(response.path("signature").asText());
    if (crc32c(signature) != response.path("signatureCrc32c").asLong(-1)) {
      throw new IOException("Cloud KMS signature failed its checksum");
    }
    return signature;
  }

  private JsonNode call(String method, String path, Object body) throws IOException {
    IOException last = null;
    for (int attempt = 1; attempt <= ATTEMPTS; attempt++) {
      HttpResponse<String> response;
      try {
        HttpRequest request =
            HttpRequest.newBuilder(endpoint.resolve(path))
                .timeout(Duration.ofSeconds(10))
                .header("Authorization", "Bearer " + accessToken())
                .header("Content-Type", "application/json")
                .method(
                    method,
                    body == null
                        ? HttpRequest.BodyPublishers.noBody()
                        : HttpRequest.BodyPublishers.ofString(JSON.writeValueAsString(body)))
                .build();
        response = http.send(request, HttpResponse.BodyHandlers.ofString());
      } catch (InterruptedException exception) {
        Thread.currentThread().interrupt();
        throw new IOException("Interrupted while calling Cloud KMS", exception);
      } catch (IOException exception) {
        last = exception; // network trouble: try again
        sleep(attempt);
        continue;
      }
      int status = response.statusCode();
      if (status / 100 == 2) {
        return JSON.readTree(response.body());
      }
      last = new IOException("Cloud KMS " + path + " answered " + status + ": " + excerpt(response.body()));
      if (status == 401) {
        accessTokenExpiresAt = Instant.EPOCH; // fetch a new token, then try again
      } else if (status != 429 && status < 500) {
        throw last; // permission denied, not found, bad request: trying again will not help
      }
      sleep(attempt);
    }
    throw last;
  }

  private synchronized String accessToken() throws IOException, InterruptedException {
    if (accessToken != null && clock.instant().isBefore(accessTokenExpiresAt)) {
      return accessToken;
    }
    HttpRequest request =
        HttpRequest.newBuilder(
                metadataEndpoint.resolve("/computeMetadata/v1/instance/service-accounts/default/token"))
            .timeout(Duration.ofSeconds(5))
            .header("Metadata-Flavor", "Google")
            .GET()
            .build();
    HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
    if (response.statusCode() != 200) {
      throw new IOException(
          "No access token from the metadata server (" + response.statusCode() + "). device-api must run on Google Cloud with a service account allowed to use the KMS key");
    }
    JsonNode token = JSON.readTree(response.body());
    accessToken = token.path("access_token").asText();
    // Renew a minute early, so a token never expires during a call.
    accessTokenExpiresAt = clock.instant().plusSeconds(Math.max(0, token.path("expires_in").asLong() - 60));
    return accessToken;
  }

  static long crc32c(byte[] data) {
    CRC32C crc = new CRC32C();
    crc.update(data);
    return crc.getValue();
  }

  private static String excerpt(String body) {
    String compact = body == null ? "" : body.replaceAll("\\s+", " ");
    return compact.length() > 300 ? compact.substring(0, 300) + "…" : compact;
  }

  private static void sleep(int attempt) throws IOException {
    if (attempt == ATTEMPTS) {
      return;
    }
    try {
      Thread.sleep(200L * attempt * attempt);
    } catch (InterruptedException exception) {
      Thread.currentThread().interrupt();
      throw new IOException("Interrupted while calling Cloud KMS", exception);
    }
  }
}
