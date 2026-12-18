package com.devicemanagement.deviceapi.security;

import com.devicemanagement.deviceapi.config.AuthProperties;
import com.devicemanagement.deviceapi.persistence.RefreshTokenEntity;
import com.devicemanagement.deviceapi.persistence.RefreshTokenRepository;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.util.Base64;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

/**
 * Refresh tokens in the database, stored as SHA-256 hashes: sessions survive restarts and any
 * copy of device-api can renew them. Each token works once; using it issues a new one.
 */
@Slf4j
@Component
@RequiredArgsConstructor
public class RefreshTokenStore {

  private static final SecureRandom RANDOM = new SecureRandom();

  private final AuthProperties authProperties;
  private final RefreshTokenRepository repository;
  private final Clock clock;

  @Transactional
  public IssuedRefreshToken issue(String userId) {
    return issue(userId, authProperties.refreshToken().ttl());
  }

  /** A token that expires sooner, for example to hand a new session to the portal. */
  @Transactional
  public IssuedRefreshToken issue(String userId, java.time.Duration ttl) {
    byte[] secret = new byte[32];
    RANDOM.nextBytes(secret);
    String token = Base64.getUrlEncoder().withoutPadding().encodeToString(secret);
    Instant expiresAt = clock.instant().plus(ttl);
    repository.save(
        new RefreshTokenEntity(hash(token), userId, utc(expiresAt), false, utc(clock.instant())));
    return new IssuedRefreshToken(token, expiresAt);
  }

  /**
   * Uses up the token and returns its user's ID. Throws InvalidRefreshTokenException when the
   * token is unknown, expired, already used or revoked.
   */
  @Transactional
  public String consume(String token) {
    String tokenHash = hash(token);
    if (repository.claim(tokenHash, utc(clock.instant())) != 1) {
      throw new InvalidRefreshTokenException();
    }
    return repository.findById(tokenHash).map(RefreshTokenEntity::getUserId).orElseThrow();
  }

  @Transactional
  public void revoke(String token) {
    repository.revoke(hash(token));
  }

  /** Ends every session of the user, for example after a password change or deactivation. */
  @Transactional
  public int revokeAllForUser(String userId) {
    return repository.revokeAllForUser(userId);
  }

  /** Expired tokens are useless; remove them daily. */
  @Scheduled(cron = "${app.auth.refresh-token.cleanup-cron:0 30 3 * * *}")
  @Transactional
  public void deleteExpired() {
    int deleted = repository.deleteExpiredBefore(utc(clock.instant()));
    if (deleted > 0) {
      log.info("Deleted {} expired refresh tokens", deleted);
    }
  }

  private static LocalDateTime utc(Instant instant) {
    return LocalDateTime.ofInstant(instant, ZoneOffset.UTC);
  }

  private static String hash(String token) {
    try {
      MessageDigest digest = MessageDigest.getInstance("SHA-256");
      byte[] hash = digest.digest((token == null ? "" : token).getBytes(StandardCharsets.UTF_8));
      return Base64.getUrlEncoder().withoutPadding().encodeToString(hash);
    } catch (NoSuchAlgorithmException exception) {
      throw new IllegalStateException("SHA-256 is unavailable", exception);
    }
  }

  public record IssuedRefreshToken(String token, Instant expiresAt) {}
}
