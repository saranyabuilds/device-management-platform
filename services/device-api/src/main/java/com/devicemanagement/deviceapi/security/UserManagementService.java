package com.devicemanagement.deviceapi.security;

import com.devicemanagement.deviceapi.audit.AuditTrail;
import java.util.Arrays;
import java.util.EnumSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.stream.Collectors;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

/**
 * Adding users, changing their details, deactivating them, resetting their passwords and assigning
 * their roles. One rule guards all of these: the caller must hold every permission the user has
 * (or would have afterwards), so nobody can take over an account, or create one, with more access
 * than their own. Every change is recorded in the audit trail.
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class UserManagementService {

  private final UserAuthenticationService users;
  private final RoleManagementService roles;
  private final PasswordPolicyValidator passwordPolicyValidator;
  private final RefreshTokenStore refreshTokenStore;
  private final AuditTrail auditTrail;

  @Transactional
  public AuthenticatedUser create(
      Authentication caller, String email, String displayName, String password, Set<String> roleIds) {
    passwordPolicyValidator.validate(password);
    roles.validateRoleAssignments(roleIds);
    requireCovers(caller, roles.permissionsForRoles(roleIds));
    String normalizedEmail = UserAuthenticationService.normalizedEmail(email);
    AuthenticatedUser user;
    try {
      user = users.insert(UUID.randomUUID().toString(), normalizedEmail, displayName, password, roleIds);
    } catch (DataIntegrityViolationException exception) {
      throw new ResponseStatusException(HttpStatus.CONFLICT, "A user with this email already exists");
    }
    auditTrail.record(
        event("USER_CREATED", user, Map.of("roles", UserAuthenticationService.sorted(roleIds))));
    return user;
  }

  /** Changes the display name and/or whether the user may sign in. */
  @Transactional
  public AuthenticatedUser update(
      Authentication caller, String userId, String displayName, Boolean active) {
    AuthenticatedUser before = requireManageable(caller, userId);
    if (Boolean.FALSE.equals(active) && userId.equals(caller.getName())) {
      throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "You cannot deactivate yourself");
    }
    AuthenticatedUser after = users.update(userId, displayName, active);

    Map<String, Object> changes = new LinkedHashMap<>();
    if (!before.displayName().equals(after.displayName())) {
      changes.put("displayName", Map.of("from", before.displayName(), "to", after.displayName()));
    }
    if (before.active() != after.active()) {
      changes.put("active", Map.of("from", before.active(), "to", after.active()));
      if (!after.active()) {
        refreshTokenStore.revokeAllForUser(userId);
      }
    }
    if (!changes.isEmpty()) {
      String action =
          before.active() == after.active()
              ? "USER_UPDATED"
              : after.active() ? "USER_ACTIVATED" : "USER_DEACTIVATED";
      auditTrail.record(event(action, after, changes));
    }
    return after;
  }

  /** Sets a new password chosen by an administrator; the user's sessions end. */
  @Transactional
  public void resetPassword(Authentication caller, String userId, String password) {
    AuthenticatedUser user = requireManageable(caller, userId);
    users.setPassword(userId, password);
    int sessions = refreshTokenStore.revokeAllForUser(userId);
    auditTrail.record(event("PASSWORD_RESET", user, Map.of("sessionsEnded", sessions)));
  }

  @Transactional
  public AuthenticatedUser assignRoles(Authentication caller, String userId, Set<String> roleIds) {
    AuthenticatedUser before = requireManageable(caller, userId);
    roles.validateRoleAssignments(roleIds);
    requireCovers(caller, roles.permissionsForRoles(roleIds));
    AuthenticatedUser after = users.assignRoles(userId, roleIds);
    auditTrail.record(
        event(
            "USER_ROLES_CHANGED",
            after,
            Map.of(
                "from", UserAuthenticationService.sorted(before.roles()),
                "to", UserAuthenticationService.sorted(after.roles()))));
    return after;
  }

  private AuthenticatedUser requireManageable(Authentication caller, String userId) {
    AuthenticatedUser user = users.findById(userId).orElseThrow(UserNotFoundException::new);
    requireCovers(caller, roles.permissionsForRoles(user.roles()));
    return user;
  }

  private static void requireCovers(Authentication caller, Set<Permission> needed) {
    Set<Permission> held = permissionsOf(caller);
    List<String> missing =
        needed.stream().filter(permission -> !held.contains(permission)).map(Enum::name).sorted().toList();
    if (!missing.isEmpty()) {
      throw new ResponseStatusException(
          HttpStatus.FORBIDDEN,
          "This user has, or would get, permissions you do not have: " + String.join(", ", missing));
    }
  }

  private static Set<Permission> permissionsOf(Authentication caller) {
    Set<String> names = Arrays.stream(Permission.values()).map(Enum::name).collect(Collectors.toSet());
    Set<Permission> held = EnumSet.noneOf(Permission.class);
    caller.getAuthorities().stream()
        .map(GrantedAuthority::getAuthority)
        .filter(names::contains)
        .map(Permission::valueOf)
        .forEach(held::add);
    return held;
  }

  private static AuditTrail.Event event(String action, AuthenticatedUser user, Map<String, ?> details) {
    return new AuditTrail.Event(AuditTrail.SOURCE_ACCESS, action, "user", user.id(), user.email(), details);
  }
}
