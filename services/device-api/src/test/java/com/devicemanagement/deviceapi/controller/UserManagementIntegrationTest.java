package com.devicemanagement.deviceapi.controller;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.patch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.devicemanagement.deviceapi.TestKeys;
import com.devicemanagement.deviceapi.persistence.AuditOutboxEntity;
import com.devicemanagement.deviceapi.persistence.AuditOutboxRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;

/**
 * Users stored in the database: adding, deactivating, password resets and changes, the rule that
 * nobody manages a user with more access than their own, and the audit events all of these write.
 * Each test works on users it creates, so tests sharing the Spring context do not interfere.
 */
@SpringBootTest
@AutoConfigureMockMvc
class UserManagementIntegrationTest {

  private static final String PASSWORD = "Str0ng-Passw0rd!";
  private static final String NEW_PASSWORD = "An0ther-Passw0rd!";

  @Autowired private MockMvc mockMvc;
  @Autowired private ObjectMapper objectMapper;
  @Autowired private AuditOutboxRepository auditOutbox;

  @Test
  void addedUserCanSignInAndTheAdditionIsAudited() throws Exception {
    String email = uniqueEmail();
    JsonNode user = createUser(superAdmin(), email, List.of("OPERATOR"));

    assertThat(user.get("active").asBoolean()).isTrue();
    assertThat(user.get("roles").toString()).contains("OPERATOR");
    login(email, PASSWORD).andExpect(status().isOk());

    AuditOutboxEntity created = lastEvent("USER_CREATED", user.get("id").asText());
    assertThat(created.getActor()).isEqualTo("admin@example.com");
    assertThat(created.getSource()).isEqualTo("access");
    assertThat(created.getResourceName()).isEqualTo(email);
    assertThat(created.getDetails()).contains("OPERATOR");
    assertThat(lastEvent("LOGIN", user.get("id").asText()).getActor()).isEqualTo(email);
  }

  @Test
  void duplicateEmailIsRefused() throws Exception {
    String email = uniqueEmail();
    createUser(superAdmin(), email, List.of("VIEWER"));

    mockMvc
        .perform(userRequest(superAdmin(), email.toUpperCase(), List.of("VIEWER")))
        .andExpect(status().isConflict());
  }

  @Test
  void weakPasswordIsRefused() throws Exception {
    mockMvc
        .perform(
            post("/api/v1/users")
                .header("Authorization", superAdmin())
                .contentType(MediaType.APPLICATION_JSON)
                .content(
                    json(
                        Map.of(
                            "email", uniqueEmail(),
                            "displayName", "Weak",
                            "password", "weak",
                            "roles", List.of("VIEWER")))))
        .andExpect(status().isBadRequest())
        .andExpect(jsonPath("$.error").value("PASSWORD_POLICY_FAILED"));
  }

  @Test
  void nobodyManagesAUserWithMoreAccessThanTheirOwn() throws Exception {
    // An Admin has every permission except ROLE_MANAGE.
    String adminEmail = uniqueEmail();
    createUser(superAdmin(), adminEmail, List.of("ADMIN"));
    String admin = bearer(login(adminEmail, PASSWORD));

    mockMvc
        .perform(userRequest(admin, uniqueEmail(), List.of("SUPER_ADMIN")))
        .andExpect(status().isForbidden());
    createUser(admin, uniqueEmail(), List.of("OPERATOR"));

    // Resetting the Super Admin's password would hand over ROLE_MANAGE.
    mockMvc
        .perform(
            post("/api/v1/users/admin/password")
                .header("Authorization", admin)
                .contentType(MediaType.APPLICATION_JSON)
                .content(json(Map.of("password", NEW_PASSWORD))))
        .andExpect(status().isForbidden());
    mockMvc
        .perform(
            patch("/api/v1/users/admin")
                .header("Authorization", admin)
                .contentType(MediaType.APPLICATION_JSON)
                .content(json(Map.of("active", false))))
        .andExpect(status().isForbidden());
  }

  @Test
  void operatorsCannotManageUsers() throws Exception {
    mockMvc
        .perform(userRequest(bearer(login("operator@example.com", "ChangeMe123!")), uniqueEmail(), List.of("VIEWER")))
        .andExpect(status().isForbidden());
  }

  @Test
  void deactivatingAUserEndsTheirSessionsAtOnce() throws Exception {
    String email = uniqueEmail();
    String userId = createUser(superAdmin(), email, List.of("VIEWER")).get("id").asText();
    JsonNode session = json(login(email, PASSWORD));

    mockMvc
        .perform(
            patch("/api/v1/users/" + userId)
                .header("Authorization", superAdmin())
                .contentType(MediaType.APPLICATION_JSON)
                .content(json(Map.of("active", false))))
        .andExpect(status().isOk())
        .andExpect(jsonPath("$.active").value(false));

    login(email, PASSWORD).andExpect(status().isUnauthorized());
    refresh(session.get("refreshToken").asText()).andExpect(status().isUnauthorized());
    mockMvc
        .perform(get("/api/v1/auth/me").header("Authorization", "Bearer " + session.get("accessToken").asText()))
        .andExpect(status().isUnauthorized());

    assertThat(lastEvent("USER_DEACTIVATED", userId).getActor()).isEqualTo("admin@example.com");
    assertThat(lastEvent("LOGIN_FAILED", email).getActor()).isEqualTo(email);
  }

  @Test
  void youCannotDeactivateYourself() throws Exception {
    mockMvc
        .perform(
            patch("/api/v1/users/admin")
                .header("Authorization", superAdmin())
                .contentType(MediaType.APPLICATION_JSON)
                .content(json(Map.of("active", false))))
        .andExpect(status().isBadRequest());
  }

  @Test
  void passwordResetReplacesThePasswordAndEndsSessions() throws Exception {
    String email = uniqueEmail();
    String userId = createUser(superAdmin(), email, List.of("VIEWER")).get("id").asText();
    JsonNode session = json(login(email, PASSWORD));

    mockMvc
        .perform(
            post("/api/v1/users/" + userId + "/password")
                .header("Authorization", superAdmin())
                .contentType(MediaType.APPLICATION_JSON)
                .content(json(Map.of("password", NEW_PASSWORD))))
        .andExpect(status().isNoContent());

    login(email, PASSWORD).andExpect(status().isUnauthorized());
    login(email, NEW_PASSWORD).andExpect(status().isOk());
    refresh(session.get("refreshToken").asText()).andExpect(status().isUnauthorized());
    assertThat(lastEvent("PASSWORD_RESET", userId).getDetails()).contains("\"sessionsEnded\":1");
  }

  @Test
  void usersChangeTheirOwnPasswordAndKeepThisSession() throws Exception {
    String email = uniqueEmail();
    String userId = createUser(superAdmin(), email, List.of("VIEWER")).get("id").asText();
    JsonNode first = json(login(email, PASSWORD));
    String token = "Bearer " + first.get("accessToken").asText();

    changePassword(token, "wrong-current-password", NEW_PASSWORD).andExpect(status().isBadRequest());

    JsonNode renewed = json(changePassword(token, PASSWORD, NEW_PASSWORD).andExpect(status().isOk()));
    mockMvc
        .perform(get("/api/v1/auth/me").header("Authorization", "Bearer " + renewed.get("accessToken").asText()))
        .andExpect(status().isOk());
    refresh(first.get("refreshToken").asText()).andExpect(status().isUnauthorized());
    login(email, NEW_PASSWORD).andExpect(status().isOk());
    assertThat(lastEvent("PASSWORD_CHANGED", userId).getActor()).isEqualTo(email);
  }

  @Test
  void roleChangesRecordBeforeAndAfter() throws Exception {
    String userId = createUser(superAdmin(), uniqueEmail(), List.of("VIEWER")).get("id").asText();

    mockMvc
        .perform(
            put("/api/v1/users/" + userId + "/roles")
                .header("Authorization", superAdmin())
                .contentType(MediaType.APPLICATION_JSON)
                .content(json(Map.of("roles", List.of("OPERATOR")))))
        .andExpect(status().isOk());

    assertThat(lastEvent("USER_ROLES_CHANGED", userId).getDetails())
        .contains("\"from\":[\"VIEWER\"]")
        .contains("\"to\":[\"OPERATOR\"]");
  }

  @Test
  void deviceRegistrationAndCertificatesAreAudited() throws Exception {
    String serial = "SN-AUDIT-" + UUID.randomUUID().toString().substring(0, 8).toUpperCase();
    mockMvc
        .perform(
            post("/api/v1/devices")
                .header("Authorization", superAdmin())
                .contentType(MediaType.APPLICATION_JSON)
                .content(
                    json(
                        Map.of(
                            "serialNumber", serial,
                            "deviceModel", "Gateway-1000",
                            "firmwareVersion", "1.0.0",
                            "customerId", "customer-001",
                            "publicKeyPem", TestKeys.publicKeyPem()))))
        .andExpect(status().isCreated());
    mockMvc
        .perform(
            org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete(
                    "/api/v1/devices/" + serial + "/certificate")
                .header("Authorization", superAdmin()))
        .andExpect(status().isOk());

    AuditOutboxEntity registered = lastEvent("REGISTERED", serial);
    assertThat(registered.getSource()).isEqualTo("device");
    assertThat(registered.getActor()).isEqualTo("admin@example.com");
    assertThat(registered.getDetails()).contains("\"withCertificate\":true");
    assertThat(lastEvent("CERTIFICATE_ISSUED", serial).getActor()).isEqualTo("admin@example.com");
    assertThat(lastEvent("CERTIFICATE_REVOKED", serial).getDetails()).contains("\"reason\":\"REVOKED\"");
  }

  private AuditOutboxEntity lastEvent(String action, String resourceId) {
    return auditOutbox.findAllByOrderByOccurredAtAsc().stream()
        .filter(event -> event.getAction().equals(action) && event.getResourceId().equals(resourceId))
        .reduce((first, second) -> second)
        .orElseThrow(() -> new AssertionError("No " + action + " event for " + resourceId));
  }

  private JsonNode createUser(String token, String email, List<String> roles) throws Exception {
    return json(mockMvc.perform(userRequest(token, email, roles)).andExpect(status().isCreated()));
  }

  private org.springframework.test.web.servlet.RequestBuilder userRequest(
      String token, String email, List<String> roles) throws Exception {
    return post("/api/v1/users")
        .header("Authorization", token)
        .contentType(MediaType.APPLICATION_JSON)
        .content(
            json(
                Map.of(
                    "email", email,
                    "displayName", "Test User",
                    "password", PASSWORD,
                    "roles", roles)));
  }

  private ResultActions changePassword(String token, String current, String next) throws Exception {
    return mockMvc.perform(
        post("/api/v1/auth/password")
            .header("Authorization", token)
            .contentType(MediaType.APPLICATION_JSON)
            .content(json(Map.of("currentPassword", current, "newPassword", next))));
  }

  private ResultActions login(String email, String password) throws Exception {
    return mockMvc.perform(
        post("/api/v1/auth/login")
            .contentType(MediaType.APPLICATION_JSON)
            .content(json(Map.of("email", email, "password", password))));
  }

  private ResultActions refresh(String refreshToken) throws Exception {
    return mockMvc.perform(
        post("/api/v1/auth/refresh")
            .contentType(MediaType.APPLICATION_JSON)
            .content(json(Map.of("refreshToken", refreshToken))));
  }

  private String superAdmin() throws Exception {
    return bearer(login("admin@example.com", "ChangeMe123!"));
  }

  private String bearer(ResultActions login) throws Exception {
    return "Bearer " + json(login.andExpect(status().isOk())).get("accessToken").asText();
  }

  private JsonNode json(ResultActions result) throws Exception {
    return objectMapper.readTree(result.andReturn().getResponse().getContentAsString());
  }

  private String json(Object value) throws Exception {
    return objectMapper.writeValueAsString(value);
  }

  private static String uniqueEmail() {
    return "user-" + UUID.randomUUID().toString().substring(0, 8) + "@example.com";
  }
}
