package com.devicemanagement.deviceapi.security;

import com.devicemanagement.deviceapi.config.AuthProperties;
import com.devicemanagement.deviceapi.persistence.UserRoleAssignmentEntity;
import com.devicemanagement.deviceapi.persistence.UserRoleAssignmentRepository;
import jakarta.annotation.PostConstruct;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.stream.Collectors;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Users (credentials and default roles) are defined in configuration and held in memory.
 * Role assignments changed through the users API are stored in the database and take
 * precedence over the configured roles, so they survive restarts.
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class UserAuthenticationService {

  private final AuthProperties authProperties;
  private final PasswordEncoder passwordEncoder;
  private final PasswordPolicyValidator passwordPolicyValidator;
  private final RoleManagementService roleManagementService;
  private final UserRoleAssignmentRepository roleAssignmentRepository;
  /** Configured users with their configured (default) roles. */
  private final Map<String, AuthenticatedUser> usersByEmail = new ConcurrentHashMap<>();
  private final Map<String, AuthenticatedUser> usersById = new ConcurrentHashMap<>();

  @PostConstruct
  void seedUsers() {
    authProperties
        .users()
        .forEach(
            seedUser -> {
              passwordPolicyValidator.validate(seedUser.password());
              roleManagementService.validateRoleAssignments(seedUser.roles());
              AuthenticatedUser user =
                  new AuthenticatedUser(
                      seedUser.id(),
                      normalizedEmail(seedUser.email()),
                      seedUser.displayName(),
                      passwordEncoder.encode(seedUser.password()),
                      seedUser.roles());
              usersByEmail.put(user.email(), user);
              usersById.put(user.id(), user);
            });
  }

  @Transactional(readOnly = true)
  public AuthenticatedUser authenticate(String email, String password) {
    return Optional.ofNullable(usersByEmail.get(normalizedEmail(email)))
        .filter(candidate -> passwordEncoder.matches(password, candidate.passwordHash()))
        .map(this::withCurrentRoles)
        .orElseThrow(InvalidCredentialsException::new);
  }

  @Transactional(readOnly = true)
  public Optional<AuthenticatedUser> findById(String id) {
    return Optional.ofNullable(usersById.get(id)).map(this::withCurrentRoles);
  }

  @Transactional(readOnly = true)
  public java.util.List<AuthenticatedUser> getUsers() {
    return usersById.values().stream()
        .map(this::withCurrentRoles)
        .sorted(java.util.Comparator.comparing(AuthenticatedUser::email))
        .toList();
  }

  @Transactional
  public AuthenticatedUser assignRoles(String userId, Set<String> roles) {
    roleManagementService.validateRoleAssignments(roles);
    AuthenticatedUser existing =
        Optional.ofNullable(usersById.get(userId))
            .orElseThrow(
                () -> new org.springframework.web.server.ResponseStatusException(
                    org.springframework.http.HttpStatus.NOT_FOUND, "User not found"));

    Set<String> assignedRoles =
        roles.stream()
            .map(RoleManagementService::normalizeRoleId)
            .collect(Collectors.toUnmodifiableSet());
    roleAssignmentRepository.deleteAllForUser(existing.id());
    roleAssignmentRepository.saveAll(
        assignedRoles.stream()
            .map(roleId -> new UserRoleAssignmentEntity(existing.id(), roleId))
            .toList());
    log.info("Stored role assignments for userId={} roles={}", existing.id(), assignedRoles);

    return withRoles(existing, assignedRoles);
  }

  /**
   * Applies stored role assignments, if any, over the configured roles. Stored roles that were
   * since deactivated are skipped so a stale assignment cannot lock a user out; if none remain,
   * the configured roles apply.
   */
  private AuthenticatedUser withCurrentRoles(AuthenticatedUser configuredUser) {
    Set<String> storedRoles =
        roleAssignmentRepository.findByUserId(configuredUser.id()).stream()
            .map(UserRoleAssignmentEntity::getRoleId)
            .collect(Collectors.toUnmodifiableSet());
    if (storedRoles.isEmpty()) {
      return configuredUser;
    }

    Set<String> assignableRoles =
        storedRoles.stream()
            .filter(roleManagementService::isAssignable)
            .collect(Collectors.toUnmodifiableSet());
    if (assignableRoles.size() != storedRoles.size()) {
      log.warn(
          "Ignoring inactive or unknown stored roles for userId={}: {}",
          configuredUser.id(),
          storedRoles.stream().filter(role -> !assignableRoles.contains(role)).toList());
    }
    return assignableRoles.isEmpty() ? configuredUser : withRoles(configuredUser, assignableRoles);
  }

  private static AuthenticatedUser withRoles(AuthenticatedUser user, Set<String> roles) {
    return new AuthenticatedUser(
        user.id(), user.email(), user.displayName(), user.passwordHash(), roles);
  }

  private String normalizedEmail(String email) {
    return email == null ? "" : email.toLowerCase(Locale.ROOT).trim();
  }
}
