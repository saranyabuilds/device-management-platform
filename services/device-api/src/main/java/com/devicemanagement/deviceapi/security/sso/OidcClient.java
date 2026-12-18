package com.devicemanagement.deviceapi.security.sso;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.stream.Collectors;
import org.springframework.security.oauth2.core.DelegatingOAuth2TokenValidator;
import org.springframework.security.oauth2.core.OAuth2Error;
import org.springframework.security.oauth2.core.OAuth2TokenValidatorResult;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtException;
import org.springframework.security.oauth2.jwt.JwtTimestampValidator;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;

/**
 * Talks to the OpenID Connect provider: reads its discovery document, builds the sign-in
 * address, exchanges the returned code for tokens and checks the ID token (signature from the
 * provider's published keys, issuer, audience and expiry). The caller checks the nonce.
 */
public class OidcClient {

  private static final Duration TIMEOUT = Duration.ofSeconds(10);

  private final OidcProperties properties;
  private final ObjectMapper objectMapper;
  private final HttpClient http =
      HttpClient.newBuilder().connectTimeout(TIMEOUT).followRedirects(HttpClient.Redirect.NEVER).build();
  private volatile Endpoints endpoints;
  private volatile JwtDecoder idTokenDecoder;

  public OidcClient(OidcProperties properties, ObjectMapper objectMapper) {
    this.properties = properties;
    this.objectMapper = objectMapper;
  }

  record Endpoints(String authorization, String token, String jwks) {}

  /** Where to send the browser to sign in. */
  public URI authorizationUri(String state, String nonce, String codeChallenge) {
    Map<String, String> query = new LinkedHashMap<>();
    query.put("response_type", "code");
    query.put("client_id", properties.clientId());
    query.put("redirect_uri", properties.callbackUrl());
    query.put("scope", "openid email profile");
    query.put("state", state);
    query.put("nonce", nonce);
    query.put("code_challenge", codeChallenge);
    query.put("code_challenge_method", "S256");
    String authorization = endpoints().authorization();
    return URI.create(authorization + (authorization.contains("?") ? "&" : "?") + form(query));
  }

  /** Exchanges the code for tokens and returns the checked ID token. */
  public Jwt exchange(String code, String codeVerifier) {
    Map<String, String> body = new LinkedHashMap<>();
    body.put("grant_type", "authorization_code");
    body.put("code", code);
    body.put("redirect_uri", properties.callbackUrl());
    body.put("client_id", properties.clientId());
    body.put("client_secret", properties.clientSecret());
    body.put("code_verifier", codeVerifier);
    HttpRequest request =
        HttpRequest.newBuilder(URI.create(endpoints().token()))
            .timeout(TIMEOUT)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("Accept", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(form(body)))
            .build();
    JsonNode response = send(request, "token request");
    String idToken = response.path("id_token").asText("");
    if (idToken.isEmpty()) {
      throw new OidcException("The provider returned no ID token");
    }
    try {
      return idTokenDecoder().decode(idToken);
    } catch (JwtException exception) {
      throw new OidcException("The ID token was refused: " + exception.getMessage());
    }
  }

  private Endpoints endpoints() {
    Endpoints current = endpoints;
    if (current == null) {
      JsonNode document =
          send(
              HttpRequest.newBuilder(
                      URI.create(properties.issuerWithoutSlash() + "/.well-known/openid-configuration"))
                  .timeout(TIMEOUT)
                  .header("Accept", "application/json")
                  .GET()
                  .build(),
              "discovery document");
      current =
          new Endpoints(
              required(document, "authorization_endpoint"),
              required(document, "token_endpoint"),
              required(document, "jwks_uri"));
      endpoints = current;
    }
    return current;
  }

  private JwtDecoder idTokenDecoder() {
    JwtDecoder current = idTokenDecoder;
    if (current == null) {
      NimbusJwtDecoder decoder = NimbusJwtDecoder.withJwkSetUri(endpoints().jwks()).build();
      decoder.setJwtValidator(
          new DelegatingOAuth2TokenValidator<>(
              new JwtTimestampValidator(Duration.ofSeconds(60)), this::checkIssuerAndAudience));
      current = decoder;
      idTokenDecoder = current;
    }
    return current;
  }

  private OAuth2TokenValidatorResult checkIssuerAndAudience(Jwt token) {
    String expected = properties.issuerWithoutSlash();
    String issuer = token.getClaimAsString("iss");
    // Google writes its issuer with or without the scheme.
    boolean issuerMatches =
        expected.equals(issuer) || expected.replaceFirst("^https://", "").equals(issuer);
    if (!issuerMatches) {
      return OAuth2TokenValidatorResult.failure(
          new OAuth2Error("invalid_token", "Unexpected issuer " + issuer, null));
    }
    if (token.getAudience() == null || !token.getAudience().contains(properties.clientId())) {
      return OAuth2TokenValidatorResult.failure(
          new OAuth2Error("invalid_token", "The token is for another client", null));
    }
    return OAuth2TokenValidatorResult.success();
  }

  private JsonNode send(HttpRequest request, String what) {
    try {
      HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
      if (response.statusCode() != 200) {
        throw new OidcException(
            "The provider's " + what + " failed with HTTP " + response.statusCode());
      }
      return objectMapper.readTree(response.body());
    } catch (IOException exception) {
      throw new OidcException("Cannot reach the provider for the " + what + ": " + exception.getMessage());
    } catch (InterruptedException exception) {
      Thread.currentThread().interrupt();
      throw new OidcException("Interrupted during the " + what);
    }
  }

  private static String required(JsonNode document, String field) {
    String value = document.path(field).asText("");
    if (value.isEmpty()) {
      throw new OidcException("The discovery document has no " + field);
    }
    return value;
  }

  private static String form(Map<String, String> values) {
    return values.entrySet().stream()
        .map(
            entry ->
                URLEncoder.encode(entry.getKey(), StandardCharsets.UTF_8)
                    + "="
                    + URLEncoder.encode(entry.getValue(), StandardCharsets.UTF_8))
        .collect(Collectors.joining("&"));
  }

  /** The provider could not be used, or answered something unacceptable. */
  public static class OidcException extends RuntimeException {
    public OidcException(String message) {
      super(message);
    }
  }
}
