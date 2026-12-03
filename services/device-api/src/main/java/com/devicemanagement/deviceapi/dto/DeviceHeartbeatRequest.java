package com.devicemanagement.deviceapi.dto;

import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;
import java.time.Instant;

public record DeviceHeartbeatRequest(
    @NotNull(message = "timestamp is required") Instant timestamp,
    @Size(max = 255, message = "firmwareVersion must be at most 255 characters") String firmwareVersion,
    @Size(max = 255, message = "status must be at most 255 characters") String status) {}
