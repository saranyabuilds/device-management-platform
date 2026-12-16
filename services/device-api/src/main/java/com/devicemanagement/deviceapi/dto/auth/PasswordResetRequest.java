package com.devicemanagement.deviceapi.dto.auth;

import jakarta.validation.constraints.NotBlank;

public record PasswordResetRequest(@NotBlank String password) {}
