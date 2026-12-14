package com.devicemanagement.deviceapi.controller;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.devicemanagement.deviceapi.TestKeys;
import com.devicemanagement.deviceapi.pki.DeviceCaProperties;
import com.devicemanagement.deviceapi.pki.DeviceCertificateAuthority;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.JWSHeader;
import com.nimbusds.jose.crypto.ECDSASigner;
import com.nimbusds.jwt.JWTClaimsSet;
import com.nimbusds.jwt.SignedJWT;
import java.io.ByteArrayInputStream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyPair;
import java.security.cert.CertificateFactory;
import java.security.cert.X509CRL;
import java.security.cert.X509Certificate;
import java.security.interfaces.ECPrivateKey;
import java.time.Duration;
import java.time.Instant;
import java.util.Date;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;

@SpringBootTest
@AutoConfigureMockMvc
class DeviceCertificateIntegrationTest {

  @Autowired private MockMvc mockMvc;
  @Autowired private ObjectMapper objectMapper;
  @Autowired private DeviceCaProperties caProperties;
  @Autowired private DeviceCertificateAuthority authority;

  @Test
  void issuesAClientCertificateSignedByTheCaForTheDevicesOwnKey() throws Exception {
    String serial = newDevice();
    KeyPair keys = TestKeys.ecKeyPair();

    JsonNode issued = issue(serial, keys).andExpect(status().isCreated()).andReturn().json();
    X509Certificate certificate = parse(issued.get("certificatePem").asText());

    certificate.verify(authority.caCertificate().getPublicKey());
    assertThat(certificate.getPublicKey()).isEqualTo(keys.getPublic());
    assertThat(certificate.getSubjectX500Principal().getName()).contains("CN=" + serial);
    assertThat(certificate.getExtendedKeyUsage()).containsExactly("1.3.6.1.5.5.7.3.2");
    assertThat(issued.get("caCertificatePem").asText()).isEqualTo(authority.caCertificatePem());
    assertThat(issued.at("/certificate/status").asText()).isEqualTo("ISSUED");
    assertThat(issued.at("/certificate/certificateId").asText())
        .isEqualTo(certificate.getSerialNumber().toString(16));

    // What the broker needs is published.
    for (String file : new String[] {"ca.crt", "crl.pem", "broker.crt", "broker.key"}) {
      assertThat(caProperties.publishDir().resolve(file)).exists();
    }
  }

  @Test
  void aDeviceSignsItsOwnHeartbeatAndNoOneElses() throws Exception {
    String serial = newDevice();
    String other = newDevice();
    KeyPair keys = TestKeys.ecKeyPair();
    issue(serial, keys).andExpect(status().isCreated());

    heartbeat(serial, deviceToken(serial, keys, Duration.ofMinutes(5)))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.connectivityStatus").value("ONLINE"));

    // Its token does not let it act for another device, or read the inventory.
    heartbeat(other, deviceToken(serial, keys, Duration.ofMinutes(5)))
        .andExpect(status().isForbidden());
    mockMvc
        .perform(
            get("/api/v1/devices")
                .header("Authorization", "Device " + deviceToken(serial, keys, Duration.ofMinutes(5))))
        .andExpect(status().isForbidden());
  }

  @Test
  void refusesTokensSignedWithAnotherKeyOrLivingTooLong() throws Exception {
    String serial = newDevice();
    KeyPair keys = TestKeys.ecKeyPair();
    issue(serial, keys).andExpect(status().isCreated());

    heartbeat(serial, deviceToken(serial, TestKeys.ecKeyPair(), Duration.ofMinutes(5)))
        .andExpect(status().isUnauthorized());
    heartbeat(serial, deviceToken(serial, keys, Duration.ofHours(1)))
        .andExpect(status().isUnauthorized());
    heartbeat(serial, "not-a-token").andExpect(status().isUnauthorized());
    // A device without a certificate cannot sign in at all.
    String uncertified = newDevice();
    heartbeat(uncertified, deviceToken(uncertified, keys, Duration.ofMinutes(5)))
        .andExpect(status().isUnauthorized());
  }

  @Test
  void revokingStopsTheDeviceAndListsTheCertificateForTheBroker() throws Exception {
    String serial = newDevice();
    KeyPair keys = TestKeys.ecKeyPair();
    String first = issue(serial, keys).andReturn().json().at("/certificate/certificateId").asText();

    // A new certificate replaces the first, which is revoked.
    KeyPair newKeys = TestKeys.ecKeyPair();
    issue(serial, newKeys).andExpect(status().isCreated());
    assertThat(revokedSerials()).contains(new BigInteger(first, 16));
    heartbeat(serial, deviceToken(serial, keys, Duration.ofMinutes(5)))
        .andExpect(status().isUnauthorized());
    heartbeat(serial, deviceToken(serial, newKeys, Duration.ofMinutes(5)))
        .andExpect(status().isOk());

    mockMvc
        .perform(delete("/api/v1/devices/" + serial + "/certificate").header("Authorization", admin()))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.status").value("REVOKED"));
    heartbeat(serial, deviceToken(serial, newKeys, Duration.ofMinutes(5)))
        .andExpect(status().isUnauthorized());
    mockMvc
        .perform(delete("/api/v1/devices/" + serial + "/certificate").header("Authorization", admin()))
        .andExpect(status().isConflict());
  }

  @Test
  void onlyDeviceWritersIssueCertificatesButAnyoneCanReadTheCa() throws Exception {
    String serial = newDevice();
    mockMvc
        .perform(
            post("/api/v1/devices/" + serial + "/certificate")
                .header("Authorization", bearer("viewer@example.com"))
                .contentType(MediaType.APPLICATION_JSON)
                .content(body(TestKeys.ecKeyPair())))
        .andExpect(status().isForbidden());
    mockMvc
        .perform(
            post("/api/v1/devices/" + serial + "/certificate")
                .header("Authorization", admin())
                .contentType(MediaType.APPLICATION_JSON)
                .content("{\"publicKeyPem\":\"not a key\"}"))
        .andExpect(status().isBadRequest());

    String ca =
        mockMvc
            .perform(get("/api/v1/devices/ca"))
            .andExpect(status().isOk())
            .andReturn()
            .getResponse()
            .getContentAsString();
    assertThat(ca).isEqualTo(authority.caCertificatePem());
  }

  @Test
  void registrationCanIssueTheCertificateDirectly() throws Exception {
    String serial = "SN-REG-" + UUID.randomUUID().toString().substring(0, 8).toUpperCase();
    mockMvc
        .perform(
            post("/api/v1/devices")
                .header("Authorization", admin())
                .contentType(MediaType.APPLICATION_JSON)
                .content(
                    objectMapper.writeValueAsString(
                        java.util.Map.of(
                            "serialNumber", serial,
                            "deviceModel", "SENSOR-HUB-X1",
                            "firmwareVersion", "1.0.0",
                            "customerId", "acme",
                            "publicKeyPem", TestKeys.publicKeyPem()))))
        .andExpect(status().isCreated())
        .andExpect(jsonPath("$.certificate.status").value("ISSUED"));
  }

  // ---- helpers ----------------------------------------------------------------------------

  private String newDevice() throws Exception {
    String serial = "SN-CERT-" + UUID.randomUUID().toString().substring(0, 8).toUpperCase();
    mockMvc
        .perform(
            post("/api/v1/devices")
                .header("Authorization", admin())
                .contentType(MediaType.APPLICATION_JSON)
                .content(
                    """
                    {"serialNumber": "%s", "deviceModel": "SENSOR-HUB-X1",
                     "firmwareVersion": "1.0.0", "customerId": "acme"}
                    """
                        .formatted(serial)))
        .andExpect(status().isCreated())
        .andExpect(jsonPath("$.certificate").doesNotExist());
    return serial;
  }

  private Result issue(String serial, KeyPair keys) throws Exception {
    return new Result(
        mockMvc.perform(
            post("/api/v1/devices/" + serial + "/certificate")
                .header("Authorization", admin())
                .contentType(MediaType.APPLICATION_JSON)
                .content(body(keys))));
  }

  private String body(KeyPair keys) throws Exception {
    return objectMapper.writeValueAsString(
        java.util.Map.of("publicKeyPem", DeviceCertificateAuthority.pem(keys.getPublic())));
  }

  private ResultActions heartbeat(String serial, String token) throws Exception {
    return mockMvc.perform(
        post("/api/v1/devices/" + serial + "/heartbeat")
            .header("Authorization", "Device " + token)
            .contentType(MediaType.APPLICATION_JSON)
            .content("{\"timestamp\": \"" + Instant.now() + "\"}"));
  }

  private static String deviceToken(String serial, KeyPair keys, Duration lifetime)
      throws Exception {
    Instant now = Instant.now();
    SignedJWT jwt =
        new SignedJWT(
            new JWSHeader(JWSAlgorithm.ES256),
            new JWTClaimsSet.Builder()
                .subject(serial)
                .audience("device-api")
                .issueTime(Date.from(now))
                .expirationTime(Date.from(now.plus(lifetime)))
                .build());
    jwt.sign(new ECDSASigner((ECPrivateKey) keys.getPrivate()));
    return jwt.serialize();
  }

  private java.util.Set<BigInteger> revokedSerials() throws Exception {
    byte[] pem = Files.readAllBytes(caProperties.publishDir().resolve("crl.pem"));
    X509CRL crl =
        (X509CRL)
            CertificateFactory.getInstance("X.509").generateCRL(new ByteArrayInputStream(pem));
    crl.verify(authority.caCertificate().getPublicKey());
    java.util.Set<BigInteger> serials = new java.util.HashSet<>();
    if (crl.getRevokedCertificates() != null) {
      crl.getRevokedCertificates().forEach(entry -> serials.add(entry.getSerialNumber()));
    }
    return serials;
  }

  private static X509Certificate parse(String pem) throws Exception {
    return (X509Certificate)
        CertificateFactory.getInstance("X.509")
            .generateCertificate(new ByteArrayInputStream(pem.getBytes(StandardCharsets.US_ASCII)));
  }

  private String admin() throws Exception {
    return bearer("admin@example.com");
  }

  private String bearer(String email) throws Exception {
    String response =
        mockMvc
            .perform(
                post("/api/v1/auth/login")
                    .contentType(MediaType.APPLICATION_JSON)
                    .content(
                        "{\"email\": \"%s\", \"password\": \"ChangeMe123!\"}".formatted(email)))
            .andExpect(status().isOk())
            .andReturn()
            .getResponse()
            .getContentAsString();
    return "Bearer " + objectMapper.readTree(response).get("accessToken").asText();
  }

  /** A request result whose body can be read as JSON. */
  private final class Result {
    private final ResultActions actions;

    Result(ResultActions actions) {
      this.actions = actions;
    }

    Result andExpect(org.springframework.test.web.servlet.ResultMatcher matcher) throws Exception {
      actions.andExpect(matcher);
      return this;
    }

    Result andReturn() {
      return this;
    }

    JsonNode json() throws Exception {
      return objectMapper.readTree(actions.andReturn().getResponse().getContentAsString());
    }
  }
}
