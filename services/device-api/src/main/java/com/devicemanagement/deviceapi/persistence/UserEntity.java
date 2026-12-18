package com.devicemanagement.deviceapi.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.time.LocalDateTime;
import lombok.Getter;
import lombok.NoArgsConstructor;
import lombok.Setter;

/** A person who can sign in. Roles are in user_role_assignments. Times are UTC. */
@Entity
@Table(name = "users")
@Getter
@Setter
@NoArgsConstructor
public class UserEntity {

  @Id
  @Column(name = "id", nullable = false, updatable = false, length = 100)
  private String id;

  /** Lower case. */
  @Column(name = "email", nullable = false, length = 320)
  private String email;

  @Column(name = "display_name", nullable = false, length = 200)
  private String displayName;

  /** BCrypt. */
  @Column(name = "password_hash", nullable = false, length = 100)
  private String passwordHash;

  /** A deactivated user cannot sign in or renew a session. */
  @Column(name = "active", nullable = false)
  private boolean active;

  @Column(name = "password_changed_at", nullable = false)
  private LocalDateTime passwordChangedAt;

  @Column(name = "created_at", nullable = false, updatable = false)
  private LocalDateTime createdAt;

  @Column(name = "updated_at", nullable = false)
  private LocalDateTime updatedAt;

  /** The OIDC issuer this user signs in with, if any. */
  @Column(name = "identity_provider", length = 500)
  private String identityProvider;

  /** The user's subject ("sub") at that issuer. */
  @Column(name = "external_subject", length = 255)
  private String externalSubject;

  /** Created by single sign-on: roles follow the provider's groups at each sign-in. */
  @Column(name = "roles_from_provider", nullable = false)
  private boolean rolesFromProvider;
}
