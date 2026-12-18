package com.devicemanagement.deviceapi.controller;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.devicemanagement.deviceapi.persistence.UserRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.JWSHeader;
import com.nimbusds.jose.crypto.RSASSASigner;
import com.nimbusds.jose.jwk.JWKSet;
import com.nimbusds.jose.jwk.RSAKey;
import com.nimbusds.jose.jwk.gen.RSAKeyGenerator;
import com.nimbusds.jwt.JWTClaimsSet;
import com.nimbusds.jwt.SignedJWT;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import jakarta.servlet.http.Cookie;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Base64;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.stream.Collectors;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

/** Single sign-on against a fake OpenID Connect provider running in the test. */
@SpringBootTest
@AutoConfigureMockMvc
class SingleSignOnIntegrationTest {

  private static final String CLIENT_ID = "dmp-portal";
  private static final FakeProvider PROVIDER = FakeProvider.start();

  @Autowired private MockMvc mockMvc;
  @Autowired private ObjectMapper objectMapper;
  @Autowired private UserRepository users;

  @DynamicPropertySource
  static void oidc(DynamicPropertyRegistry registry) {
    registry.add("app.auth.oidc.issuer", PROVIDER::issuer);
    registry.add("app.auth.oidc.client-id", () -> CLIENT_ID);
    registry.add("app.auth.oidc.client-secret", () -> "test-secret");
    registry.add("app.auth.oidc.display-name", () -> "Test IdP");
    registry.add("app.auth.oidc.redirect-base-url", () -> "https://portal.example");
    registry.add(
        "app.auth.oidc.role-mapping",
        () -> "group:platform-operators=OPERATOR, group:platform-operators=VIEWER, email:boss@corp.example=ADMIN");
  }

  @AfterAll
  static void stop() {
    PROVIDER.server.stop(0);
  }

  @Test
  void tellsThePortalWhichProviderToOffer() throws Exception {
    mockMvc
        .perform(get("/api/v1/auth/sso"))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.enabled").value(true))
        .andExpect(jsonPath("$.name").value("Test IdP"));
  }

  @Test
  void startSendsTheBrowserToTheProviderWithPkceAndASecureCookie() throws Exception {
    MvcResult start = mockMvc.perform(get("/api/v1/auth/sso/start")).andExpect(status().isFound()).andReturn();
    URI redirect = URI.create(start.getResponse().getRedirectedUrl());
    Map<String, String> query = query(redirect.getRawQuery());

    assertThat(redirect.toString()).startsWith(PROVIDER.issuer() + "/authorize?");
    assertThat(query)
        .containsEntry("client_id", CLIENT_ID)
        .containsEntry("redirect_uri", "https://portal.example/api/v1/auth/sso/callback")
        .containsEntry("code_challenge_method", "S256")
        .containsKeys("state", "nonce", "code_challenge");
    Cookie cookie = start.getResponse().getCookie("dmp_sso");
    assertThat(cookie.isHttpOnly()).isTrue();
    assertThat(cookie.getSecure()).isTrue();
    assertThat(cookie.getPath()).isEqualTo("/api/v1/auth/sso");
  }

  @Test
  void createsAUserWithMappedRolesAndFollowsTheGroupsLater() throws Exception {
    String subject = "sub-" + UUID.randomUUID();
    String email = "ops-" + UUID.randomUUID() + "@corp.example";

    JsonNode session = session(signIn(identity(subject, email, List.of("platform-operators"))));
    assertThat(session.at("/user/email").asText()).isEqualTo(email);
    assertThat(roles(session)).containsExactlyInAnyOrder("OPERATOR", "VIEWER");
    assertThat(users.findByEmail(email)).get().satisfies(user -> {
      assertThat(user.isRolesFromProvider()).isTrue();
      assertThat(user.getExternalSubject()).isEqualTo(subject);
    });

    // Found again by subject, with a new address; the roles follow the provider's groups.
    Map<String, Object> moved = identity(subject, "renamed-" + email, List.of("other"));
    moved.put("email", "renamed-" + email);
    assertThat(signIn(moved)).contains("#sso_error=no-access");
    Map<String, Object> promoted = identity(subject, "boss@corp.example", List.of());
    JsonNode again = session(signIn(promoted));
    assertThat(again.at("/user/email").asText()).isEqualTo(email);
    assertThat(roles(again)).containsExactly("ADMIN");
  }

  @Test
  void linksAnExistingAccountByEmailAndKeepsItsRoles() throws Exception {
    JsonNode session =
        session(signIn(identity("viewer-at-idp", "viewer@example.com", List.of("platform-operators"))));

    assertThat(roles(session)).containsExactly("VIEWER");
    assertThat(users.findByEmail("viewer@example.com")).get().satisfies(user -> {
      assertThat(user.isRolesFromProvider()).isFalse();
      assertThat(user.getExternalSubject()).isEqualTo("viewer-at-idp");
    });
  }

  @Test
  void refusesSomeoneNoRuleLetsIn() throws Exception {
    String email = "stranger-" + UUID.randomUUID() + "@elsewhere.example";
    assertThat(signIn(identity("s-" + UUID.randomUUID(), email, List.of("visitors"))))
        .isEqualTo("https://portal.example/login#sso_error=no-access");
    assertThat(users.findByEmail(email)).isEmpty();
  }

  @Test
  void refusesAnUnverifiedEmail() throws Exception {
    Map<String, Object> claims = identity("u-" + UUID.randomUUID(), "boss@corp.example", List.of());
    claims.put("email_verified", false);
    assertThat(signIn(claims)).endsWith("#sso_error=unverified");
  }

  @Test
  void refusesAStateOrNonceThatDoesNotMatch() throws Exception {
    MvcResult start = mockMvc.perform(get("/api/v1/auth/sso/start")).andReturn();
    Map<String, String> query = query(URI.create(start.getResponse().getRedirectedUrl()).getRawQuery());
    Cookie cookie = start.getResponse().getCookie("dmp_sso");
    Map<String, Object> claims = identity("n-1", "boss@corp.example", List.of());

    String code = PROVIDER.code(claims, query.get("nonce"), query.get("code_challenge"));
    assertThat(callback(code, "another-state", cookie)).endsWith("#sso_error=expired");
    code = PROVIDER.code(claims, query.get("nonce"), query.get("code_challenge"));
    assertThat(callback(code, query.get("state"), null)).endsWith("#sso_error=expired");

    code = PROVIDER.code(claims, "another-nonce", query.get("code_challenge"));
    assertThat(callback(code, query.get("state"), cookie)).endsWith("#sso_error=failed");
  }

  @Test
  void reportsACancelledSignIn() throws Exception {
    MvcResult result =
        mockMvc.perform(get("/api/v1/auth/sso/callback").param("error", "access_denied")).andReturn();
    assertThat(result.getResponse().getRedirectedUrl()).endsWith("#sso_error=cancelled");
  }

  @Test
  void theHandOffTokenWorksOnce() throws Exception {
    String location = signIn(identity("o-" + UUID.randomUUID(), "boss@corp.example", List.of()));
    String token = location.substring(location.indexOf("#sso=") + 5);
    refresh(token).andExpect(status().isOk());
    refresh(token).andExpect(status().isUnauthorized());
  }

  // --- helpers -------------------------------------------------------------------------------

  private static Map<String, Object> identity(String subject, String email, List<String> groups) {
    Map<String, Object> claims = new HashMap<>();
    claims.put("sub", subject);
    claims.put("email", email);
    claims.put("email_verified", true);
    claims.put("name", "Test " + subject);
    claims.put("groups", groups);
    return claims;
  }

  /** Runs the whole flow; returns where the browser is sent at the end. */
  private String signIn(Map<String, Object> claims) throws Exception {
    MvcResult start = mockMvc.perform(get("/api/v1/auth/sso/start")).andReturn();
    Map<String, String> query = query(URI.create(start.getResponse().getRedirectedUrl()).getRawQuery());
    String code = PROVIDER.code(claims, query.get("nonce"), query.get("code_challenge"));
    return callback(code, query.get("state"), start.getResponse().getCookie("dmp_sso"));
  }

  private String callback(String code, String state, Cookie cookie) throws Exception {
    var request = get("/api/v1/auth/sso/callback").param("code", code).param("state", state);
    if (cookie != null) request.cookie(cookie);
    return mockMvc.perform(request).andExpect(status().isFound()).andReturn().getResponse().getRedirectedUrl();
  }

  private JsonNode session(String location) throws Exception {
    assertThat(location).startsWith("https://portal.example/login#sso=");
    String token = location.substring(location.indexOf("#sso=") + 5);
    return objectMapper.readTree(
        refresh(token).andExpect(status().isOk()).andReturn().getResponse().getContentAsString());
  }

  private org.springframework.test.web.servlet.ResultActions refresh(String token) throws Exception {
    return mockMvc.perform(
        post("/api/v1/auth/refresh")
            .contentType(MediaType.APPLICATION_JSON)
            .content(objectMapper.writeValueAsString(Map.of("refreshToken", token))));
  }

  private static List<String> roles(JsonNode session) {
    List<String> roles = new java.util.ArrayList<>();
    session.at("/user/roles").forEach(role -> roles.add(role.asText()));
    return roles;
  }

  private static Map<String, String> query(String raw) {
    return Arrays.stream(raw.split("&"))
        .map(pair -> pair.split("=", 2))
        .collect(
            Collectors.toMap(
                pair -> URLDecoder.decode(pair[0], StandardCharsets.UTF_8),
                pair -> URLDecoder.decode(pair[1], StandardCharsets.UTF_8)));
  }

  /** Discovery, JWKS and a token endpoint that checks the PKCE verifier. */
  static final class FakeProvider {
    final HttpServer server;
    final RSAKey key;
    final Map<String, Grant> grants = new ConcurrentHashMap<>();

    record Grant(Map<String, Object> claims, String nonce, String challenge) {}

    private FakeProvider(HttpServer server, RSAKey key) {
      this.server = server;
      this.key = key;
    }

    static FakeProvider start() {
      try {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        FakeProvider provider =
            new FakeProvider(server, new RSAKeyGenerator(2048).keyID("test-key").generate());
        server.createContext("/.well-known/openid-configuration", provider::discovery);
        server.createContext("/jwks", provider::jwks);
        server.createContext("/token", provider::token);
        server.start();
        return provider;
      } catch (Exception exception) {
        throw new IllegalStateException(exception);
      }
    }

    String issuer() {
      return "http://127.0.0.1:" + server.getAddress().getPort();
    }

    String code(Map<String, Object> claims, String nonce, String challenge) {
      String code = UUID.randomUUID().toString();
      grants.put(code, new Grant(claims, nonce, challenge));
      return code;
    }

    private void discovery(HttpExchange exchange) throws IOException {
      send(exchange, 200, String.format(
          "{\"issuer\":\"%1$s\",\"authorization_endpoint\":\"%1$s/authorize\","
              + "\"token_endpoint\":\"%1$s/token\",\"jwks_uri\":\"%1$s/jwks\"}", issuer()));
    }

    private void jwks(HttpExchange exchange) throws IOException {
      send(exchange, 200, new JWKSet(key.toPublicJWK()).toString());
    }

    private void token(HttpExchange exchange) throws IOException {
      Map<String, String> form = query(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
      Grant grant = grants.remove(form.get("code"));
      if (grant == null || !CLIENT_ID.equals(form.get("client_id"))
          || !challenge(form.get("code_verifier")).equals(grant.challenge())) {
        send(exchange, 400, "{\"error\":\"invalid_grant\"}");
        return;
      }
      try {
        JWTClaimsSet.Builder claims = new JWTClaimsSet.Builder()
            .issuer(issuer())
            .audience(CLIENT_ID)
            .issueTime(new Date())
            .expirationTime(new Date(System.currentTimeMillis() + 300_000))
            .claim("nonce", grant.nonce());
        grant.claims().forEach(claims::claim);
        SignedJWT token = new SignedJWT(
            new JWSHeader.Builder(JWSAlgorithm.RS256).keyID(key.getKeyID()).build(), claims.build());
        token.sign(new RSASSASigner(key));
        send(exchange, 200, "{\"id_token\":\"" + token.serialize() + "\",\"token_type\":\"Bearer\"}");
      } catch (Exception exception) {
        send(exchange, 500, "{}");
      }
    }

    private static String challenge(String verifier) {
      try {
        byte[] hash = MessageDigest.getInstance("SHA-256")
            .digest((verifier == null ? "" : verifier).getBytes(StandardCharsets.UTF_8));
        return Base64.getUrlEncoder().withoutPadding().encodeToString(hash);
      } catch (Exception exception) {
        throw new IllegalStateException(exception);
      }
    }

    private static void send(HttpExchange exchange, int status, String body) throws IOException {
      byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
      exchange.getResponseHeaders().add("Content-Type", "application/json");
      exchange.sendResponseHeaders(status, bytes.length);
      exchange.getResponseBody().write(bytes);
      exchange.close();
    }
  }
}
