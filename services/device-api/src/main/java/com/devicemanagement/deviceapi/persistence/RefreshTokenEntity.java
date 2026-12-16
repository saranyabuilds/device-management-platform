package com.devicemanagement.deviceapi.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.time.LocalDateTime;
import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.NoArgsConstructor;

/** A refresh token, stored only as its SHA-256 hash. Times are UTC. */
@Entity
@Table(name = "refresh_tokens")
@Getter
@NoArgsConstructor
@AllArgsConstructor
public class RefreshTokenEntity {

  @Id
  @Column(name = "token_hash", nullable = false, updatable = false, length = 64)
  private String tokenHash;

  @Column(name = "user_id", nullable = false, length = 100)
  private String userId;

  @Column(name = "expires_at", nullable = false)
  private LocalDateTime expiresAt;

  /** Set once the token was used (rotated) or the session ended. */
  @Column(name = "revoked", nullable = false)
  private boolean revoked;

  @Column(name = "created_at", nullable = false)
  private LocalDateTime createdAt;
}
