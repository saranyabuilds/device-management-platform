package com.devicemanagement.deviceapi.security.sso;

import com.devicemanagement.deviceapi.audit.AuditTrail;
import com.devicemanagement.deviceapi.config.AuthProperties;
import com.devicemanagement.deviceapi.persistence.UserEntity;
import com.devicemanagement.deviceapi.persistence.UserRepository;
import com.devicemanagement.deviceapi.security.AuthenticatedUser;
import com.devicemanagement.deviceapi.security.RefreshTokenStore;
import com.devicemanagement.deviceapi.security.RoleManagementService;
import com.devicemanagement.deviceapi.security.UserAuthenticationService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.LocalDateTime;
import java.util.Base64;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import lombok.extern.slf4j.Slf4j;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Sign-in through the OpenID Connect provider (authorization code flow with PKCE).
 *
 * <p>{@link #start} creates a random state, nonce and PKCE verifier, kept in a short-lived,
 * signed, HttpOnly cookie rather than on the server, so any copy of device-api can finish the
 * flow. {@link #finish} checks the state against the cookie, exchanges the code, checks the ID
 * token and its nonce, then finds or creates the user and returns a refresh token valid for two
 * minutes. The portal exchanges it at /auth/refresh for an ordinary session: the platform's own
 * tokens, so the other services need nothing new.
 *
 * <p>A returning user is found by issuer and subject, a first-time user by verified email (an
 * existing account is linked and keeps its roles), and otherwise created, with roles from the
 * role mapping; such users' roles follow the mapping at every sign-in. Nobody is let in without
 * a role.
 */
@Slf4j
public class SingleSignOnService {

  public static final String FLOW_COOKIE = "dmp_sso";
  static final Duration FLOW_TTL = Duration.ofMinutes(10);
  static final Duration HANDOFF_TTL = Duration.ofMinutes(2);
  private static final SecureRandom RANDOM = new SecureRandom();

  private final OidcProperties properties;
  private final OidcClient client;
  private final UserRepository users;
  private final UserAuthenticationService userAuthentication;
  private final RoleManagementService roles;
  private final RefreshTokenStore refreshTokens;
  private final AuditTrail auditTrail;
  private final ObjectMapper objectMapper;
  private final TransactionTemplate transactions;
  private final Clock clock;
  private final byte[] cookieKey;

  public SingleSignOnService(
      OidcProperties properties,
      OidcClient client,
      UserRepository users,
      UserAuthenticationService userAuthentication,
      RoleManagementService roles,
      RefreshTokenStore refreshTokens,
      AuditTrail auditTrail,
      ObjectMapper objectMapper,
      TransactionTemplate transactions,
      AuthProperties authProperties,
      Clock clock) {
    this.properties = properties;
    this.client = client;
    this.users = users;
    this.userAuthentication = userAuthentication;
    this.roles = roles;
    this.refreshTokens = refreshTokens;
    this.auditTrail = auditTrail;
    this.objectMapper = objectMapper;
    this.transactions = transactions;
    this.clock = clock;
    this.cookieKey = sha256("sso-flow:" + authProperties.jwt().secret());
    properties.roleRules(); // Refuse to start with a mapping that cannot be read.
  }

  public boolean enabled() {
    return properties.enabled();
  }

  public String displayName() {
    return properties.displayName();
  }

  /** Where the portal is; the user returns there, with a session or a reason. */
  public String portalLoginUrl() {
    return properties.redirectBaseUrl() + "/login";
  }

  public boolean secureCookie() {
    return properties.redirectBaseUrl().startsWith("https://");
  }

  public record Start(URI redirect, String flowCookie) {}

  public Start start() {
    String state = randomToken();
    String nonce = randomToken();
    String verifier = randomToken() + randomToken();
    String challenge = base64(sha256(verifier));
    long expires = clock.instant().plus(FLOW_TTL).getEpochSecond();
    String cookie =
        sign(writeJson(Map.of("state", state, "nonce", nonce, "verifier", verifier, "expires", expires)));
    return new Start(client.authorizationUri(state, nonce, challenge), cookie);
  }

  /**
   * Finishes the sign-in and returns a refresh token for the new session. Throws {@link
   * SsoRefusedException} with a reason the portal can show.
   */
  public String finish(String code, String state, String flowCookie, String providerError) {
    if (providerError != null && !providerError.isBlank()) {
      throw refused("cancelled", null, "provider answered " + providerError);
    }
    JsonNode flow = readFlow(flowCookie);
    if (code == null || state == null || !constantTimeEquals(state, flow.path("state").asText())) {
      throw refused("expired", null, "state does not match the sign-in started in this browser");
    }
    Jwt idToken;
    try {
      idToken = client.exchange(code, flow.path("verifier").asText());
    } catch (OidcClient.OidcException exception) {
      throw refused("failed", null, exception.getMessage());
    }
    if (!constantTimeEquals(flow.path("nonce").asText(), Objects.toString(idToken.getClaim("nonce"), ""))) {
      throw refused("failed", null, "the ID token's nonce does not match");
    }
    String email = UserAuthenticationService.normalizedEmail(idToken.getClaimAsString("email"));
    if (email.isEmpty()) {
      throw refused("unverified", null, "the provider sent no email address");
    }
    if (properties.requireVerifiedEmail() && !Boolean.TRUE.equals(emailVerified(idToken))) {
      throw refused("unverified", email, "the provider has not verified the email address");
    }
    AuthenticatedUser user = transactions.execute(status -> signIn(idToken, email));
    auditTrail.recordAs(
        user.email(),
        user.displayName(),
        new AuditTrail.Event(
            AuditTrail.SOURCE_ACCESS,
            "LOGIN",
            "user",
            user.id(),
            user.email(),
            Map.of("method", "single sign-on", "provider", properties.displayName())));
    return refreshTokens.issue(user.id(), HANDOFF_TTL).token();
  }

  private AuthenticatedUser signIn(Jwt idToken, String email) {
    String issuer = properties.issuerWithoutSlash();
    String subject = idToken.getSubject();
    Set<String> mapped = mappedRoles(email, groups(idToken));
    String displayName = Optional.ofNullable(idToken.getClaimAsString("name")).filter(n -> !n.isBlank()).orElse(email);

    Optional<UserEntity> found = users.findByIdentityProviderAndExternalSubject(issuer, subject);
    if (found.isEmpty()) {
      found = users.findByEmail(email);
      found.ifPresent(
          user -> {
            if (user.getIdentityProvider() != null) {
              // The address belongs to another identity at the provider.
              throw refused("failed", email, "the email is linked to another identity");
            }
            user.setIdentityProvider(issuer);
            user.setExternalSubject(subject);
            log.info("Linked user id={} to single sign-on", user.getId());
          });
    }
    UserEntity user;
    if (found.isPresent()) {
      user = found.get();
      if (!user.isActive()) {
        throw refused("inactive", email, "the user is deactivated");
      }
      if (user.isRolesFromProvider()) {
        if (mapped.isEmpty()) throw refused("no-access", email, "no role mapping matches");
        userAuthentication.assignRoles(user.getId(), mapped);
      }
    } else {
      if (mapped.isEmpty()) throw refused("no-access", email, "no role mapping matches");
      String id = UUID.randomUUID().toString();
      // A random password nobody knows: the user signs in through the provider. An
      // administrator can still set a password for them.
      userAuthentication.insert(id, email, displayName, randomToken() + randomToken() + "-Aa1", mapped);
      user = users.findById(id).orElseThrow();
      user.setIdentityProvider(issuer);
      user.setExternalSubject(subject);
      user.setRolesFromProvider(true);
      auditTrail.recordAs(
          email,
          displayName,
          new AuditTrail.Event(
              AuditTrail.SOURCE_ACCESS,
              "USER_CREATED",
              "user",
              id,
              email,
              Map.of("from", "single sign-on", "roles", mapped.stream().sorted().toList())));
      log.info("Created user id={} at first single sign-on", id);
    }
    user.setUpdatedAt(LocalDateTime.now(clock));
    return userAuthentication.findById(user.getId()).orElseThrow();
  }

  Set<String> mappedRoles(String email, List<String> groups) {
    Set<String> result = new LinkedHashSet<>();
    for (OidcProperties.RoleRule rule : properties.roleRules()) {
      if (!rule.matches(email, groups)) continue;
      if (roles.isAssignable(rule.role())) {
        result.add(rule.role());
      } else {
        log.warn("Role mapping names {}, which is not an active role; ignored", rule.role());
      }
    }
    return result;
  }

  private List<String> groups(Jwt idToken) {
    Object claim = idToken.getClaim(properties.groupsClaim());
    if (claim instanceof List<?> list) {
      return list.stream().map(String::valueOf).toList();
    }
    return claim == null ? List.of() : List.of(String.valueOf(claim));
  }

  private static Boolean emailVerified(Jwt idToken) {
    Object claim = idToken.getClaim("email_verified");
    return claim instanceof Boolean verified ? verified : "true".equals(String.valueOf(claim));
  }

  private SsoRefusedException refused(String reason, String email, String detail) {
    log.warn("Single sign-on refused ({}): {}", reason, detail);
    String who = email == null ? "unknown" : email;
    auditTrail.recordAs(
        who,
        null,
        new AuditTrail.Event(
            AuditTrail.SOURCE_ACCESS,
            "LOGIN_FAILED",
            "user",
            who,
            email,
            Map.of("method", "single sign-on", "reason", reason)));
    return new SsoRefusedException(reason);
  }

  private JsonNode readFlow(String cookie) {
    if (cookie == null || !cookie.contains(".")) {
      throw refused("expired", null, "no sign-in in progress in this browser");
    }
    String payload = cookie.substring(0, cookie.lastIndexOf('.'));
    String signature = cookie.substring(cookie.lastIndexOf('.') + 1);
    if (!constantTimeEquals(signature, base64(hmac(payload)))) {
      throw refused("expired", null, "the sign-in cookie was altered");
    }
    try {
      JsonNode flow = objectMapper.readTree(Base64.getUrlDecoder().decode(payload));
      if (flow.path("expires").asLong() < clock.instant().getEpochSecond()) {
        throw refused("expired", null, "the sign-in took longer than 10 minutes");
      }
      return flow;
    } catch (java.io.IOException | IllegalArgumentException exception) {
      throw refused("expired", null, "the sign-in cookie cannot be read");
    }
  }

  private String sign(String json) {
    String payload = base64(json.getBytes(StandardCharsets.UTF_8));
    return payload + "." + base64(hmac(payload));
  }

  private byte[] hmac(String payload) {
    try {
      Mac mac = Mac.getInstance("HmacSHA256");
      mac.init(new SecretKeySpec(cookieKey, "HmacSHA256"));
      return mac.doFinal(payload.getBytes(StandardCharsets.UTF_8));
    } catch (GeneralSecurityException exception) {
      throw new IllegalStateException(exception);
    }
  }

  private String writeJson(Map<String, Object> value) {
    try {
      return objectMapper.writeValueAsString(value);
    } catch (com.fasterxml.jackson.core.JsonProcessingException exception) {
      throw new IllegalStateException(exception);
    }
  }

  private static String randomToken() {
    byte[] bytes = new byte[24];
    RANDOM.nextBytes(bytes);
    return base64(bytes);
  }

  private static String base64(byte[] bytes) {
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
  }

  private static byte[] sha256(String text) {
    try {
      return MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
    } catch (GeneralSecurityException exception) {
      throw new IllegalStateException(exception);
    }
  }

  private static boolean constantTimeEquals(String a, String b) {
    return MessageDigest.isEqual(
        a.getBytes(StandardCharsets.UTF_8), b.getBytes(StandardCharsets.UTF_8));
  }

  /** The sign-in was refused; {@code reason} is shown by the portal. */
  public static class SsoRefusedException extends RuntimeException {
    private final String reason;

    public SsoRefusedException(String reason) {
      super("Single sign-on refused: " + reason);
      this.reason = reason;
    }

    public String reason() {
      return reason;
    }
  }
}
