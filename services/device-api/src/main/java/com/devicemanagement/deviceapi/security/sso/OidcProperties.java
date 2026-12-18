package com.devicemanagement.deviceapi.security.sso;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * Single sign-on through an OpenID Connect provider (Google, Microsoft Entra ID, Okta,
 * Keycloak …). Off unless an issuer is set.
 *
 * @param issuer the provider's issuer URL, for example https://accounts.google.com; its
 *     /.well-known/openid-configuration is read for the other endpoints
 * @param clientId the OAuth client registered at the provider
 * @param clientSecret its secret
 * @param displayName shown on the sign-in button ("Sign in with …")
 * @param redirectBaseUrl the portal's public address, for example https://demo.example.com; the
 *     provider sends the user back to {redirectBaseUrl}/api/v1/auth/sso/callback
 * @param roleMapping who gets which role, as rules separated by commas:
 *     {@code group:<group>=ROLE}, {@code email:<address>=ROLE}, {@code domain:<domain>=ROLE} or
 *     {@code *=ROLE} (everyone the provider signs in). A user matching no rule is refused.
 * @param groupsClaim the ID token claim that lists the user's groups
 * @param requireVerifiedEmail refuse users whose email the provider has not verified
 */
@ConfigurationProperties(prefix = "app.auth.oidc")
public record OidcProperties(
    String issuer,
    String clientId,
    String clientSecret,
    String displayName,
    String redirectBaseUrl,
    String roleMapping,
    String groupsClaim,
    Boolean requireVerifiedEmail) {

  public OidcProperties {
    issuer = trimmed(issuer);
    clientId = trimmed(clientId);
    clientSecret = clientSecret == null ? "" : clientSecret;
    displayName = displayName == null || displayName.isBlank() ? "single sign-on" : displayName;
    redirectBaseUrl = trimmed(redirectBaseUrl).replaceAll("/+$", "");
    roleMapping = trimmed(roleMapping);
    groupsClaim = groupsClaim == null || groupsClaim.isBlank() ? "groups" : groupsClaim.trim();
    requireVerifiedEmail = requireVerifiedEmail == null || requireVerifiedEmail;
  }

  public boolean enabled() {
    return !issuer.isEmpty();
  }

  /** The issuer without a trailing slash, as it must appear in ID tokens. */
  public String issuerWithoutSlash() {
    return issuer.replaceAll("/+$", "");
  }

  public String callbackUrl() {
    return redirectBaseUrl + "/api/v1/auth/sso/callback";
  }

  public List<RoleRule> roleRules() {
    List<RoleRule> rules = new ArrayList<>();
    for (String entry : roleMapping.split("[,;\\s]+")) {
      if (entry.isBlank()) continue;
      int equals = entry.lastIndexOf('=');
      if (equals <= 0 || equals == entry.length() - 1) {
        throw new IllegalStateException("app.auth.oidc.role-mapping: cannot read '" + entry + "'");
      }
      String match = entry.substring(0, equals).trim();
      String role = entry.substring(equals + 1).trim().toUpperCase(Locale.ROOT);
      if (!match.equals("*") && !match.matches("(group|email|domain):.+")) {
        throw new IllegalStateException(
            "app.auth.oidc.role-mapping: '" + match + "' must be group:, email:, domain: or *");
      }
      rules.add(new RoleRule(match, role));
    }
    return rules;
  }

  /** One rule of the role mapping. */
  public record RoleRule(String match, String role) {

    boolean matches(String email, List<String> groups) {
      if (match.equals("*")) return true;
      String value = match.substring(match.indexOf(':') + 1);
      if (match.startsWith("group:")) return groups.contains(value);
      if (match.startsWith("email:")) return value.equalsIgnoreCase(email);
      return email.toLowerCase(Locale.ROOT).endsWith("@" + value.toLowerCase(Locale.ROOT));
    }
  }

  private static String trimmed(String value) {
    return value == null ? "" : value.trim();
  }
}
