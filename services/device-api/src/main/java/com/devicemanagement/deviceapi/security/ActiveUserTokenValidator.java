package com.devicemanagement.deviceapi.security;

import com.devicemanagement.deviceapi.persistence.UserEntity;
import com.devicemanagement.deviceapi.persistence.UserRepository;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.temporal.ChronoUnit;
import java.util.Optional;
import org.springframework.security.oauth2.core.OAuth2Error;
import org.springframework.security.oauth2.core.OAuth2ErrorCodes;
import org.springframework.security.oauth2.core.OAuth2TokenValidator;
import org.springframework.security.oauth2.core.OAuth2TokenValidatorResult;
import org.springframework.security.oauth2.jwt.Jwt;

/**
 * Refuses an access token whose user was deactivated, deleted, or changed password after the
 * token was issued, so those take effect in device-api at once rather than when the token
 * expires. (firmware-api and telemetry-api check only the signature and expiry, so there an
 * access token keeps working until it expires, at most JWT_ACCESS_TOKEN_TTL.)
 */
public class ActiveUserTokenValidator implements OAuth2TokenValidator<Jwt> {

  private static final OAuth2Error REVOKED =
      new OAuth2Error(OAuth2ErrorCodes.INVALID_TOKEN, "The session has ended", null);

  private final UserRepository users;

  public ActiveUserTokenValidator(UserRepository users) {
    this.users = users;
  }

  @Override
  public OAuth2TokenValidatorResult validate(Jwt token) {
    Optional<UserEntity> user = users.findById(token.getSubject());
    Instant issuedAt = token.getIssuedAt();
    boolean valid =
        user.filter(UserEntity::isActive)
            .filter(
                candidate ->
                    issuedAt == null
                        || !issuedAt.isBefore(
                            candidate
                                .getPasswordChangedAt()
                                .toInstant(ZoneOffset.UTC)
                                .truncatedTo(ChronoUnit.SECONDS)))
            .isPresent();
    return valid ? OAuth2TokenValidatorResult.success() : OAuth2TokenValidatorResult.failure(REVOKED);
  }
}
