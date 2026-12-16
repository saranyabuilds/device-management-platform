package com.devicemanagement.deviceapi.security;

import com.devicemanagement.deviceapi.audit.AuditTrail;
import com.devicemanagement.deviceapi.config.AuthProperties;
import com.devicemanagement.deviceapi.persistence.UserEntity;
import com.devicemanagement.deviceapi.persistence.UserRepository;
import com.devicemanagement.deviceapi.persistence.UserRoleAssignmentEntity;
import com.devicemanagement.deviceapi.persistence.UserRoleAssignmentRepository;
import jakarta.annotation.PostConstruct;
import java.time.Clock;
import java.time.LocalDateTime;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Collectors;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Users and their roles are stored in the database. Users listed in configuration (app.auth.users)
 * are added at startup when no user with that ID or email exists, with their configured password
 * and roles; after that, changes made through the users API are kept, and the configured password
 * no longer applies.
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class UserAuthenticationService {

  private final AuthProperties authProperties;
  private final PasswordEncoder passwordEncoder;
  private final PasswordPolicyValidator passwordPolicyValidator;
  private final RoleManagementService roleManagementService;
  private final UserRepository userRepository;
  private final UserRoleAssignmentRepository roleAssignmentRepository;
  private final AuditTrail auditTrail;
  private final Clock clock;
  /** Compared against when the email is unknown, so a miss takes as long as a wrong password. */
  private String unknownUserHash;

  @PostConstruct
  void seedUsers() {
    unknownUserHash = passwordEncoder.encode("unknown-user-" + System.nanoTime());
    authProperties.users().forEach(this::addConfiguredUserIfMissing);
  }

  private void addConfiguredUserIfMissing(AuthProperties.SeedUser seedUser) {
    String email = normalizedEmail(seedUser.email());
    if (userRepository.existsById(seedUser.id()) || userRepository.existsByEmail(email)) {
      return;
    }
    passwordPolicyValidator.validate(seedUser.password());
    roleManagementService.validateRoleAssignments(seedUser.roles());
    try {
      // Users seeded before users were stored keep any role assignments made since.
      boolean hasStoredRoles = !roleAssignmentRepository.findByUserId(seedUser.id()).isEmpty();
      insert(seedUser.id(), email, seedUser.displayName(), seedUser.password(),
          hasStoredRoles ? Set.of() : seedUser.roles());
      auditTrail.record(
          new AuditTrail.Event(
              AuditTrail.SOURCE_ACCESS, "USER_CREATED", "user", seedUser.id(), email,
              Map.of("from", "configuration", "roles", sorted(seedUser.roles()))));
      log.info("Added configured user id={}", seedUser.id());
    } catch (DataIntegrityViolationException exception) {
      // Another copy of device-api added it at the same moment.
      log.debug("Configured user id={} was added concurrently", seedUser.id());
    }
  }

  /** Stores a new user; the caller checks permissions and the password policy. */
  @Transactional
  public AuthenticatedUser insert(
      String id, String email, String displayName, String password, Set<String> roles) {
    LocalDateTime now = LocalDateTime.now(clock);
    UserEntity entity = new UserEntity();
    entity.setId(id);
    entity.setEmail(normalizedEmail(email));
    entity.setDisplayName(displayName.trim());
    entity.setPasswordHash(passwordEncoder.encode(password));
    entity.setActive(true);
    entity.setPasswordChangedAt(now);
    entity.setCreatedAt(now);
    entity.setUpdatedAt(now);
    userRepository.saveAndFlush(entity);
    storeRoles(id, roles);
    return toUser(entity);
  }

  /** The user with this email and password, if active; otherwise InvalidCredentialsException. */
  @Transactional(readOnly = true)
  public AuthenticatedUser authenticate(String email, String password) {
    Optional<UserEntity> candidate = userRepository.findByEmail(normalizedEmail(email));
    boolean matches =
        passwordEncoder.matches(
            password == null ? "" : password,
            candidate.map(UserEntity::getPasswordHash).orElse(unknownUserHash));
    return candidate
        .filter(user -> matches && user.isActive())
        .map(this::toUser)
        .orElseThrow(InvalidCredentialsException::new);
  }

  /** The user, active or not. */
  @Transactional(readOnly = true)
  public Optional<AuthenticatedUser> findById(String id) {
    return userRepository.findById(id).map(this::toUser);
  }

  @Transactional(readOnly = true)
  public List<AuthenticatedUser> getUsers() {
    return userRepository.findAll().stream()
        .map(this::toUser)
        .sorted(Comparator.comparing(AuthenticatedUser::email))
        .toList();
  }

  @Transactional(readOnly = true)
  public boolean passwordMatches(String userId, String password) {
    return userRepository
        .findById(userId)
        .map(user -> passwordEncoder.matches(password == null ? "" : password, user.getPasswordHash()))
        .orElse(false);
  }

  @Transactional
  public void setPassword(String userId, String password) {
    passwordPolicyValidator.validate(password);
    UserEntity user = requireEntity(userId);
    LocalDateTime now = LocalDateTime.now(clock);
    user.setPasswordHash(passwordEncoder.encode(password));
    user.setPasswordChangedAt(now);
    user.setUpdatedAt(now);
  }

  @Transactional
  public AuthenticatedUser update(String userId, String displayName, Boolean active) {
    UserEntity user = requireEntity(userId);
    if (displayName != null && !displayName.isBlank()) {
      user.setDisplayName(displayName.trim());
    }
    if (active != null) {
      user.setActive(active);
    }
    user.setUpdatedAt(LocalDateTime.now(clock));
    return toUser(user);
  }

  @Transactional
  public AuthenticatedUser assignRoles(String userId, Set<String> roles) {
    roleManagementService.validateRoleAssignments(roles);
    UserEntity user = requireEntity(userId);
    roleAssignmentRepository.deleteAllForUser(user.getId());
    storeRoles(user.getId(), roles);
    log.info("Stored role assignments for userId={} roles={}", user.getId(), sorted(roles));
    return toUser(user);
  }

  private void storeRoles(String userId, Set<String> roles) {
    roleAssignmentRepository.saveAll(
        roles.stream()
            .map(RoleManagementService::normalizeRoleId)
            .distinct()
            .map(roleId -> new UserRoleAssignmentEntity(userId, roleId))
            .toList());
  }

  private UserEntity requireEntity(String userId) {
    return userRepository.findById(userId).orElseThrow(UserNotFoundException::new);
  }

  /** Roles that were since deactivated or deleted are left out, so they grant nothing. */
  private AuthenticatedUser toUser(UserEntity entity) {
    Set<String> roles =
        roleAssignmentRepository.findByUserId(entity.getId()).stream()
            .map(UserRoleAssignmentEntity::getRoleId)
            .filter(roleManagementService::isAssignable)
            .collect(Collectors.toUnmodifiableSet());
    return new AuthenticatedUser(
        entity.getId(),
        entity.getEmail(),
        entity.getDisplayName(),
        entity.getPasswordHash(),
        roles,
        entity.isActive());
  }

  static List<String> sorted(Set<String> roles) {
    return roles.stream().map(RoleManagementService::normalizeRoleId).sorted().toList();
  }

  public static String normalizedEmail(String email) {
    return email == null ? "" : email.toLowerCase(Locale.ROOT).trim();
  }
}
