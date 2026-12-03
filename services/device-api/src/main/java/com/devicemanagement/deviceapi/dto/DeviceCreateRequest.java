package com.devicemanagement.deviceapi.dto;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import lombok.Builder;

@Builder
public record DeviceCreateRequest(
    @NotBlank(message = "serialNumber is required")
        @Size(max = 255, message = "serialNumber must be at most 255 characters")
        String serialNumber,
    @NotBlank(message = "deviceModel is required")
        @Size(max = 255, message = "deviceModel must be at most 255 characters")
        String deviceModel,
    @NotBlank(message = "firmwareVersion is required")
        @Size(max = 255, message = "firmwareVersion must be at most 255 characters")
        String firmwareVersion,
    @NotBlank(message = "customerId is required")
        @Size(max = 255, message = "customerId must be at most 255 characters")
        String customerId,
    @Size(max = 255, message = "location must be at most 255 characters") String location) {}
