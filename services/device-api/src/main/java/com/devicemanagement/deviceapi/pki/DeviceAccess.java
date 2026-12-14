package com.devicemanagement.deviceapi.pki;

import java.util.Locale;
import org.springframework.security.core.Authentication;
import org.springframework.stereotype.Component;

/** For @PreAuthorize: is the caller this device, signed in with its own certificate key? */
@Component("deviceAccess")
public class DeviceAccess {

  public boolean isDevice(Authentication authentication, String serialNumber) {
    return authentication != null
        && serialNumber != null
        && authentication.getAuthorities().stream()
            .anyMatch(
                authority ->
                    DeviceTokenAuthenticationFilter.DEVICE_AUTHORITY.equals(authority.getAuthority()))
        && authentication.getName().equals(serialNumber.trim().toUpperCase(Locale.ROOT));
  }
}
