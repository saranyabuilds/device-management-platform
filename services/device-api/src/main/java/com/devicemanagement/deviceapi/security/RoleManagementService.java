package com.devicemanagement.deviceapi.security;

import com.devicemanagement.deviceapi.audit.AuditTrail;
import com.devicemanagement.deviceapi.persistence.RoleEntity;
import com.devicemanagement.deviceapi.persistence.RoleRepository;
import jakarta.annotation.PostConstruct;
import java.util.Arrays;
import java.util.EnumSet;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.data.domain.Sort;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

/**
 * Roles are stored in the database. Built-in system roles are defined here and re-applied on
 * every startup, so code stays the source of truth for them; custom roles created through the
 * API persist across restarts.
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class RoleManagementService {

  private static final List<RoleDefinition> SYSTEM_ROLES =
      List.of(
          systemRole(
              UserRole.SUPER_ADMIN,
              "Super Admin",
              "Full platform administration",
              EnumSet.allOf(Permission.class)),
          systemRole(
              UserRole.ADMIN,
              "Admin",
              "Administrative access without role ownership",
              EnumSet.complementOf(EnumSet.of(Permission.ROLE_MANAGE))),
          systemRole(
              UserRole.OPERATOR,
              "Operator",
              "Device, firmware and campaign operations; releases need an approver",
              Set.of(
                  Permission.DEVICE_READ,
                  Permission.DEVICE_WRITE,
                  Permission.FIRMWARE_READ,
                  Permission.FIRMWARE_WRITE,
                  Permission.CAMPAIGN_READ,
                  Permission.CAMPAIGN_WRITE,
                  Permission.TELEMETRY_READ)),
          systemRole(
              UserRole.VIEWER,
              "Viewer",
              "Read-only access",
              Set.of(
                  Permission.DEVICE_READ,
                  Permission.FIRMWARE_READ,
                  Permission.CAMPAIGN_READ,
                  Permission.TELEMETRY_READ)));

  private final RoleRepository roleRepository;
  private final AuditTrail auditTrail;

  @PostConstruct
  void seedSystemRoles() {
    Map<String, RoleEntity> existing =
        roleRepository.findAllById(SYSTEM_ROLES.stream().map(RoleDefinition::id).toList()).stream()
            .collect(Collectors.toMap(RoleEntity::getId, role -> role));

    List<RoleEntity> toSave =
        SYSTEM_ROLES.stream()
            .map(
                definition -> {
                  RoleEntity entity = existing.getOrDefault(definition.id(), new RoleEntity());
                  entity.setId(definition.id());
                  applyDefinition(entity, definition);
                  return entity;
                })
            .toList();
    roleRepository.saveAll(toSave);
    log.info("System roles synchronized: {}", toSave.stream().map(RoleEntity::getId).toList());
  }

  @Transactional(readOnly = true)
  public Set<Permission> permissionsForRoles(Set<String> roleIds) {
    return roleIds.stream()
        .map(this::requireActiveRole)
        .flatMap(role -> role.permissions().stream())
        .collect(Collectors.toUnmodifiableSet());
  }

  @Transactional(readOnly = true)
  public List<RoleDefinition> getRoles() {
    return roleRepository.findAll(Sort.by("id")).stream().map(RoleManagementService::toDefinition).toList();
  }

  public List<Permission> getPermissions() {
    return Arrays.stream(Permission.values()).toList();
  }

  @Transactional
  public RoleDefinition createRole(String name, String description, Set<Permission> permissions) {
    String id = normalizeRoleId(name);
    if (roleRepository.existsById(id)) {
      throw roleAlreadyExists();
    }

    RoleEntity entity = new RoleEntity();
    entity.setId(id);
    applyDefinition(entity, new RoleDefinition(id, name.trim(), description, permissions, true, false));
    try {
      roleRepository.saveAndFlush(entity);
    } catch (DataIntegrityViolationException exception) {
      // Lost a race with a concurrent create of the same role id.
      throw roleAlreadyExists();
    }
    RoleDefinition created = toDefinition(entity);
    auditTrail.record(
        new AuditTrail.Event(
            AuditTrail.SOURCE_ACCESS, "ROLE_CREATED", "role", created.id(), created.name(),
            Map.of("permissions", permissionNames(created.permissions()))));
    return created;
  }

  @Transactional
  public RoleDefinition updateRole(
      String roleId, String name, String description, Set<Permission> permissions, boolean active) {
    RoleEntity existing = requireRoleEntity(roleId);
    if (existing.isSystemRole()) {
      throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "System roles cannot be changed");
    }

    RoleDefinition before = toDefinition(existing);
    applyDefinition(
        existing,
        new RoleDefinition(existing.getId(), name.trim(), description, permissions, active, false));
    RoleDefinition after = toDefinition(roleRepository.save(existing));
    auditTrail.record(
        new AuditTrail.Event(
            AuditTrail.SOURCE_ACCESS,
            before.active() == after.active()
                ? "ROLE_UPDATED"
                : after.active() ? "ROLE_ACTIVATED" : "ROLE_DEACTIVATED",
            "role",
            after.id(),
            after.name(),
            Map.of(
                "permissions",
                Map.of(
                    "from", permissionNames(before.permissions()),
                    "to", permissionNames(after.permissions())))));
    return after;
  }

  private static List<String> permissionNames(Set<Permission> permissions) {
    return permissions.stream().map(Enum::name).sorted().toList();
  }

  @Transactional(readOnly = true)
  public void validateRoleAssignments(Set<String> roleIds) {
    roleIds.forEach(this::requireActiveRole);
  }

  /** Whether the role exists and is active; used to skip stale stored assignments. */
  @Transactional(readOnly = true)
  public boolean isAssignable(String roleId) {
    return roleRepository.findById(normalizeRoleId(roleId)).map(RoleEntity::isActive).orElse(false);
  }

  private RoleDefinition requireActiveRole(String roleId) {
    RoleDefinition role = toDefinition(requireRoleEntity(roleId));
    if (!role.active()) {
      throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Role is inactive: " + roleId);
    }
    return role;
  }

  private RoleEntity requireRoleEntity(String roleId) {
    return roleRepository
        .findById(normalizeRoleId(roleId))
        .orElseThrow(
            () -> new ResponseStatusException(HttpStatus.BAD_REQUEST, "Unknown role: " + roleId));
  }

  private static ResponseStatusException roleAlreadyExists() {
    return new ResponseStatusException(HttpStatus.CONFLICT, "Role already exists");
  }

  private static void applyDefinition(RoleEntity entity, RoleDefinition definition) {
    entity.setName(definition.name());
    entity.setDescription(definition.description());
    entity.setActive(definition.active());
    entity.setSystemRole(definition.systemRole());
    entity.setPermissions(new HashSet<>(definition.permissions()));
  }

  private static RoleDefinition toDefinition(RoleEntity entity) {
    return new RoleDefinition(
        entity.getId(),
        entity.getName(),
        entity.getDescription(),
        Set.copyOf(entity.getPermissions()),
        entity.isActive(),
        entity.isSystemRole());
  }

  private static RoleDefinition systemRole(
      UserRole role, String name, String description, Set<Permission> permissions) {
    return new RoleDefinition(role.name(), name, description, Set.copyOf(permissions), true, true);
  }

  /** Canonical role id, e.g. "audit reviewer" -> "AUDIT_REVIEWER". */
  static String normalizeRoleId(String value) {
    return value == null
        ? ""
        : value.trim().replaceAll("[^A-Za-z0-9]+", "_").toUpperCase(Locale.ROOT);
  }
}
