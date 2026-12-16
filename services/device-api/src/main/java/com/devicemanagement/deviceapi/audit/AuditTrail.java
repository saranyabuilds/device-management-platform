package com.devicemanagement.deviceapi.audit;

import com.devicemanagement.deviceapi.persistence.AuditOutboxEntity;
import com.devicemanagement.deviceapi.persistence.AuditOutboxRepository;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.HttpServletRequest;
import java.time.Clock;
import java.time.LocalDateTime;
import java.util.Map;
import java.util.UUID;
import lombok.RequiredArgsConstructor;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.util.StringUtils;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

/**
 * Records device-api's events for the platform audit trail: sign-ins (including failed ones),
 * user and role changes, device registration and certificates. Events are written to the
 * audit_outbox table in the caller's transaction, so an event is kept exactly when its change
 * is; AuditRelay then copies them into the shared trail that firmware-api serves.
 */
@Component
@RequiredArgsConstructor
public class AuditTrail {

  public static final String SOURCE_ACCESS = "access";
  public static final String SOURCE_DEVICE = "device";
  /** Actor when no request is being handled (startup, scheduled work). */
  public static final String SYSTEM = "system";
  public static final String ANONYMOUS = "anonymous";

  private final AuditOutboxRepository outbox;
  private final ObjectMapper objectMapper;
  private final Clock clock;

  /** What happened, to which resource. */
  public record Event(
      String source,
      String action,
      String resourceType,
      String resourceId,
      String resourceName,
      Map<String, ?> details) {}

  /** Records an event by the signed-in user (or device) of the current request. */
  @Transactional
  public void record(Event event) {
    Actor actor = currentActor();
    save(event, actor.id(), actor.name());
  }

  /** Records an event for an actor that is not signed in yet, such as a sign-in attempt. */
  @Transactional
  public void recordAs(String actor, String actorName, Event event) {
    save(event, StringUtils.hasText(actor) ? truncate(actor.trim(), 320) : ANONYMOUS, actorName);
  }

  private void save(Event event, String actor, String actorName) {
    outbox.save(
        new AuditOutboxEntity(
            UUID.randomUUID().toString(),
            LocalDateTime.now(clock),
            actor,
            truncate(actorName, 200),
            truncate(clientAddress(), 64),
            event.source(),
            event.action(),
            event.resourceType(),
            truncate(event.resourceId(), 320),
            truncate(event.resourceName(), 320),
            json(event.details())));
  }

  private record Actor(String id, String name) {}

  private static Actor currentActor() {
    Authentication authentication = SecurityContextHolder.getContext().getAuthentication();
    if (authentication instanceof JwtAuthenticationToken token) {
      String email = token.getToken().getClaimAsString("email");
      return new Actor(
          StringUtils.hasText(email) ? email : token.getName(),
          token.getToken().getClaimAsString("name"));
    }
    if (authentication != null && authentication.isAuthenticated()) {
      // A device signed in with its own key (DeviceTokenAuthenticationFilter): its serial.
      return new Actor("device:" + authentication.getName(), null);
    }
    return new Actor(currentRequest() == null ? SYSTEM : ANONYMOUS, null);
  }

  /** The client's address: the first X-Forwarded-For entry (set by Caddy), else the peer. */
  private static String clientAddress() {
    HttpServletRequest request = currentRequest();
    if (request == null) {
      return null;
    }
    String forwarded = request.getHeader("X-Forwarded-For");
    if (StringUtils.hasText(forwarded)) {
      return forwarded.split(",")[0].trim();
    }
    return request.getRemoteAddr();
  }

  private static HttpServletRequest currentRequest() {
    return RequestContextHolder.getRequestAttributes() instanceof ServletRequestAttributes attributes
        ? attributes.getRequest()
        : null;
  }

  private String json(Map<String, ?> details) {
    try {
      return objectMapper.writeValueAsString(details == null ? Map.of() : details);
    } catch (JsonProcessingException exception) {
      throw new IllegalArgumentException("Audit details must be serializable", exception);
    }
  }

  private static String truncate(String value, int max) {
    return value == null || value.length() <= max ? value : value.substring(0, max);
  }
}
