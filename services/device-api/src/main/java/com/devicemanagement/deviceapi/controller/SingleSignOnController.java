package com.devicemanagement.deviceapi.controller;

import com.devicemanagement.deviceapi.security.sso.SingleSignOnService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import java.net.URI;
import java.time.Duration;
import java.util.Map;
import lombok.RequiredArgsConstructor;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseCookie;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.CookieValue;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * Single sign-on (OIDC). The portal's button opens /start; the provider returns the browser to
 * /callback, which sends it to the portal's /login with {@code #sso=<token>} (a refresh token
 * valid for two minutes, exchanged at /auth/refresh) or {@code #sso_error=<reason>}. The URL
 * fragment never reaches a server or its logs.
 */
@RestController
@RequiredArgsConstructor
@RequestMapping("/api/v1/auth/sso")
@Tag(name = "Single sign-on", description = "Sign-in through an OpenID Connect provider")
public class SingleSignOnController {

  private static final String COOKIE_PATH = "/api/v1/auth/sso";

  private final SingleSignOnService sso;

  @GetMapping
  @Operation(summary = "Whether single sign-on is offered, and the provider's name")
  public Map<String, Object> settings() {
    return sso.enabled()
        ? Map.of("enabled", true, "name", sso.displayName())
        : Map.of("enabled", false);
  }

  @GetMapping("/start")
  @Operation(summary = "Sends the browser to the provider to sign in")
  public ResponseEntity<Void> start() {
    if (!sso.enabled()) return ResponseEntity.notFound().build();
    SingleSignOnService.Start start = sso.start();
    return ResponseEntity.status(HttpStatus.FOUND)
        .location(start.redirect())
        .header(HttpHeaders.SET_COOKIE, flowCookie(start.flowCookie(), Duration.ofMinutes(10)))
        .header(HttpHeaders.CACHE_CONTROL, "no-store")
        .build();
  }

  @GetMapping("/callback")
  @Operation(summary = "Where the provider returns the browser")
  public ResponseEntity<Void> callback(
      @RequestParam(required = false) String code,
      @RequestParam(required = false) String state,
      @RequestParam(required = false) String error,
      @CookieValue(name = SingleSignOnService.FLOW_COOKIE, required = false) String flow) {
    if (!sso.enabled()) return ResponseEntity.notFound().build();
    String fragment;
    try {
      fragment = "sso=" + sso.finish(code, state, flow, error);
    } catch (SingleSignOnService.SsoRefusedException refused) {
      fragment = "sso_error=" + refused.reason();
    }
    return ResponseEntity.status(HttpStatus.FOUND)
        .location(URI.create(sso.portalLoginUrl() + "#" + fragment))
        .header(HttpHeaders.SET_COOKIE, flowCookie("", Duration.ZERO))
        .header(HttpHeaders.CACHE_CONTROL, "no-store")
        .build();
  }

  private String flowCookie(String value, Duration maxAge) {
    return ResponseCookie.from(SingleSignOnService.FLOW_COOKIE, value)
        .httpOnly(true)
        .secure(sso.secureCookie())
        .sameSite("Lax")
        .path(COOKIE_PATH)
        .maxAge(maxAge)
        .build()
        .toString();
  }
}
