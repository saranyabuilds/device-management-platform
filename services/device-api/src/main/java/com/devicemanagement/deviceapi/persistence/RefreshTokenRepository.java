package com.devicemanagement.deviceapi.persistence;

import java.time.LocalDateTime;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface RefreshTokenRepository extends JpaRepository<RefreshTokenEntity, String> {

  /**
   * Marks a token used, if it is still usable. Returns 1 for exactly one caller, so two requests
   * racing with the same token (on any copy of the service) cannot both renew the session.
   */
  @Modifying(flushAutomatically = true, clearAutomatically = true)
  @Query(
      "update RefreshTokenEntity t set t.revoked = true "
          + "where t.tokenHash = :hash and t.revoked = false and t.expiresAt > :now")
  int claim(@Param("hash") String tokenHash, @Param("now") LocalDateTime now);

  @Modifying(flushAutomatically = true, clearAutomatically = true)
  @Query("update RefreshTokenEntity t set t.revoked = true where t.tokenHash = :hash")
  int revoke(@Param("hash") String tokenHash);

  @Modifying(flushAutomatically = true, clearAutomatically = true)
  @Query("update RefreshTokenEntity t set t.revoked = true where t.userId = :userId and t.revoked = false")
  int revokeAllForUser(@Param("userId") String userId);

  @Modifying(flushAutomatically = true, clearAutomatically = true)
  @Query("delete from RefreshTokenEntity t where t.expiresAt < :before")
  int deleteExpiredBefore(@Param("before") LocalDateTime before);
}
