package com.devicemanagement.deviceapi;

import static org.assertj.core.api.Assertions.assertThat;

import com.devicemanagement.deviceapi.dto.DeviceCreateRequest;
import com.devicemanagement.deviceapi.dto.DeviceHeartbeatRequest;
import com.devicemanagement.deviceapi.dto.DeviceResponse;
import com.devicemanagement.deviceapi.security.AuthSessionService;
import com.devicemanagement.deviceapi.security.AuthenticatedUser;
import com.devicemanagement.deviceapi.security.Permission;
import com.devicemanagement.deviceapi.security.RoleDefinition;
import com.devicemanagement.deviceapi.security.RoleManagementService;
import com.devicemanagement.deviceapi.security.TokenPair;
import com.devicemanagement.deviceapi.security.UserAuthenticationService;
import com.devicemanagement.deviceapi.service.DeviceService;
import java.time.Instant;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.context.ConfigurableApplicationContext;

/**
 * Boots the application twice against the same database to prove that devices, custom roles,
 * role assignments, users and sign-in sessions survive a restart (previously they lived in
 * memory).
 */
class PersistenceAcrossRestartIntegrationTest {

  private final String databaseUrl =
      "jdbc:h2:mem:restart_"
          + UUID.randomUUID()
          + ";MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;DEFAULT_NULL_ORDERING=HIGH;DB_CLOSE_DELAY=-1";

  @Test
  void devicesRolesAssignmentsUsersAndSessionsSurviveRestart() {
    DeviceResponse registered;
    TokenPair session;
    try (ConfigurableApplicationContext firstRun = start()) {
      DeviceService devices = firstRun.getBean(DeviceService.class);
      registered =
          devices.createDevice(
              new DeviceCreateRequest(
                  "sn-restart-0001", "thermostat-x1", "1.0.0", "acme-corp", "Plant A", TestKeys.publicKeyPem()));
      devices.ingestHeartbeat(
          "SN-RESTART-0001", new DeviceHeartbeatRequest(Instant.now(), "1.0.1", null));

      firstRun
          .getBean(RoleManagementService.class)
          .createRole("Demo user", "Demo access", Set.of(Permission.DEVICE_READ, Permission.AUDIT_READ));
      firstRun.getBean(UserAuthenticationService.class).assignRoles("operator", Set.of("demo user"));
      firstRun.getBean(UserAuthenticationService.class).setPassword("viewer", "Changed-Passw0rd!");
      session = firstRun.getBean(AuthSessionService.class).login("viewer@example.com", "Changed-Passw0rd!");
    }

    try (ConfigurableApplicationContext secondRun = start()) {
      DeviceResponse reloaded =
          secondRun.getBean(DeviceService.class).getDeviceBySerialNumber("SN-RESTART-0001");
      assertThat(reloaded.id()).isEqualTo(registered.id());
      assertThat(reloaded.firmwareVersion()).isEqualTo("1.0.1");
      assertThat(reloaded.connectivityStatus()).isEqualTo("ONLINE");
      assertThat(reloaded.location()).isEqualTo("Plant A");
      assertThat(registered.certificate().status()).isEqualTo("ISSUED");
      assertThat(reloaded.certificate()).isEqualTo(registered.certificate());
      assertThat(reloaded.createdAt()).isEqualTo(registered.createdAt());

      RoleManagementService roles = secondRun.getBean(RoleManagementService.class);
      assertThat(roles.getRoles())
          .extracting(RoleDefinition::id)
          .contains("DEMO_USER", "SUPER_ADMIN", "ADMIN", "OPERATOR", "VIEWER");

      AuthenticatedUser operator =
          secondRun.getBean(UserAuthenticationService.class).findById("operator").orElseThrow();
      assertThat(operator.roles()).containsExactly("DEMO_USER");
      assertThat(roles.permissionsForRoles(operator.roles()))
          .containsExactlyInAnyOrder(Permission.DEVICE_READ, Permission.AUDIT_READ);

      // The changed password is kept (configuration does not overwrite it), and the session
      // started before the restart can be renewed.
      AuthSessionService sessions = secondRun.getBean(AuthSessionService.class);
      assertThat(sessions.login("viewer@example.com", "Changed-Passw0rd!").user().id()).isEqualTo("viewer");
      assertThat(sessions.refresh(session.refreshToken()).user().id()).isEqualTo("viewer");
    }
  }

  private ConfigurableApplicationContext start() {
    // Command-line style arguments so they override application.yml (builder
    // .properties() would only set lower-precedence defaults).
    return new SpringApplicationBuilder(DeviceApiApplication.class)
        .run(
            "--spring.datasource.url=" + databaseUrl,
            "--server.port=0",
            "--app.devices.heartbeat.scheduler-enabled=false");
  }
}
