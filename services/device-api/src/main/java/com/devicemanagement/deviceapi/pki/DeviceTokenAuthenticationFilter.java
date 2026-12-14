package com.devicemanagement.deviceapi.pki;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.List;
import lombok.extern.slf4j.Slf4j;
import org.springframework.security.authentication.InsufficientAuthenticationException;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.AuthenticationEntryPoint;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * Signs in a device that sends {@code Authorization: Device <token>} (see DeviceTokenVerifier).
 * The device gets only the DEVICE authority, which DeviceAccess limits to its own serial number.
 * Requests with a Bearer token are left to the user token check.
 */
@Slf4j
public class DeviceTokenAuthenticationFilter extends OncePerRequestFilter {

  public static final String SCHEME = "Device ";
  public static final String DEVICE_AUTHORITY = "DEVICE";

  private final DeviceTokenVerifier verifier;
  private final AuthenticationEntryPoint entryPoint;

  public DeviceTokenAuthenticationFilter(
      DeviceTokenVerifier verifier, AuthenticationEntryPoint entryPoint) {
    this.verifier = verifier;
    this.entryPoint = entryPoint;
  }

  @Override
  protected void doFilterInternal(
      HttpServletRequest request, HttpServletResponse response, FilterChain chain)
      throws ServletException, IOException {
    String header = request.getHeader("Authorization");
    if (header == null || !header.regionMatches(true, 0, SCHEME, 0, SCHEME.length())) {
      chain.doFilter(request, response);
      return;
    }
    try {
      String serialNumber = verifier.verify(header.substring(SCHEME.length()).trim());
      SecurityContextHolder.getContext()
          .setAuthentication(
              UsernamePasswordAuthenticationToken.authenticated(
                  serialNumber, null, List.of(new SimpleGrantedAuthority(DEVICE_AUTHORITY))));
    } catch (DeviceTokenVerifier.InvalidDeviceTokenException exception) {
      log.warn("Rejected device token: {}", exception.getMessage());
      SecurityContextHolder.clearContext();
      entryPoint.commence(
          request, response, new InsufficientAuthenticationException(exception.getMessage()));
      return;
    }
    chain.doFilter(request, response);
  }
}
