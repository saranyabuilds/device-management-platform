package com.devicemanagement.deviceapi.dto.auth;

import jakarta.validation.constraints.Size;

/** Fields left out are not changed. */
public record UserUpdateRequest(@Size(min = 1, max = 200) String displayName, Boolean active) {}
