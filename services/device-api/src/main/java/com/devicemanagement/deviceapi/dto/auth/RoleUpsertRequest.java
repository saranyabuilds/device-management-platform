package com.devicemanagement.deviceapi.dto.auth;

import com.devicemanagement.deviceapi.security.Permission;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.Size;
import java.util.Set;

public record RoleUpsertRequest(
    @NotBlank @Size(max = 100) String name,
    @Size(max = 1000) String description,
    @NotEmpty Set<Permission> permissions,
    boolean active) {}
