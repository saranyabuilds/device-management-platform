package com.devicemanagement.deviceapi.security;

import com.devicemanagement.deviceapi.audit.AuditTrail;
import java.util.Map;
import lombok.RequiredArgsConstructor;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

/** Sign-in, session renewal, sign-out and password changes, each recorded in the audit trail. */
@Service
@RequiredArgsConstructor
public class AuthSessionService {

  private final UserAuthenticationService userAuthenticationService;
  private final JwtTokenService jwtTokenService;
  private final RefreshTokenStore refreshTokenStore;
  private final RoleManagementService roleManagementService;
  private final AuditTrail auditTrail;

  public TokenPair login(String email, String password) {
    String attempted = UserAuthenticationService.normalizedEmail(email);
    AuthenticatedUser user;
    try {
      user = userAuthenticationService.authenticate(email, password);
    } catch (InvalidCredentialsException exception) {
      // The reason (unknown email, wrong password, deactivated) stays out of the response.
      auditTrail.recordAs(
          attempted, null, event("LOGIN_FAILED", attempted, attempted, Map.of()));
      throw exception;
    }
    TokenPair tokens = issueTokenPair(user);
    auditTrail.recordAs(
        user.email(), user.displayName(), event("LOGIN", user.id(), user.email(), Map.of()));
    return tokens;
  }

  @Transactional
  public TokenPair refresh(String refreshToken) {
    String userId = refreshTokenStore.consume(refreshToken);
    AuthenticatedUser user =
        userAuthenticationService
            .findById(userId)
            .filter(AuthenticatedUser::active)
            .orElseThrow(InvalidRefreshTokenException::new);
    return issueTokenPair(user);
  }

  public void logout(String refreshToken) {
    refreshTokenStore.revoke(refreshToken);
  }

  /**
   * The signed-in user changes their own password. Every session of theirs ends, and this one
   * continues with the new tokens returned.
   */
  @Transactional
  public TokenPair changePassword(String userId, String currentPassword, String newPassword) {
    if (!userAuthenticationService.passwordMatches(userId, currentPassword)) {
      throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "The current password is wrong");
    }
    userAuthenticationService.setPassword(userId, newPassword);
    refreshTokenStore.revokeAllForUser(userId);
    AuthenticatedUser user =
        userAuthenticationService.findById(userId).orElseThrow(UserNotFoundException::new);
    auditTrail.record(event("PASSWORD_CHANGED", user.id(), user.email(), Map.of()));
    return issueTokenPair(user);
  }

  private TokenPair issueTokenPair(AuthenticatedUser user) {
    JwtTokenService.IssuedAccessToken accessToken = jwtTokenService.issueAccessToken(user);
    RefreshTokenStore.IssuedRefreshToken refreshToken = refreshTokenStore.issue(user.id());
    return new TokenPair(
        accessToken.token(),
        accessToken.expiresAt(),
        refreshToken.token(),
        refreshToken.expiresAt(),
        user,
        roleManagementService.permissionsForRoles(user.roles()));
  }

  private static AuditTrail.Event event(
      String action, String userId, String email, Map<String, ?> details) {
    return new AuditTrail.Event(AuditTrail.SOURCE_ACCESS, action, "user", userId, email, details);
  }
}
