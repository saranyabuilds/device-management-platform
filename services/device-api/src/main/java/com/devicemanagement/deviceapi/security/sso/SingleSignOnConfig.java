package com.devicemanagement.deviceapi.security.sso;

import com.devicemanagement.deviceapi.audit.AuditTrail;
import com.devicemanagement.deviceapi.config.AuthProperties;
import com.devicemanagement.deviceapi.persistence.UserRepository;
import com.devicemanagement.deviceapi.security.RefreshTokenStore;
import com.devicemanagement.deviceapi.security.RoleManagementService;
import com.devicemanagement.deviceapi.security.UserAuthenticationService;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.time.Clock;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

@Slf4j
@Configuration
@EnableConfigurationProperties(OidcProperties.class)
public class SingleSignOnConfig {

  @Bean
  SingleSignOnService singleSignOnService(
      OidcProperties properties,
      ObjectMapper objectMapper,
      UserRepository users,
      UserAuthenticationService userAuthentication,
      RoleManagementService roles,
      RefreshTokenStore refreshTokens,
      AuditTrail auditTrail,
      PlatformTransactionManager transactionManager,
      AuthProperties authProperties,
      Clock clock) {
    if (properties.enabled()) {
      if (properties.clientId().isEmpty() || properties.redirectBaseUrl().isEmpty()) {
        throw new IllegalStateException(
            "Single sign-on needs app.auth.oidc.client-id and app.auth.oidc.redirect-base-url");
      }
      log.info("Single sign-on through {} ({})", properties.displayName(), properties.issuer());
    }
    return new SingleSignOnService(
        properties,
        new OidcClient(properties, objectMapper),
        users,
        userAuthentication,
        roles,
        refreshTokens,
        auditTrail,
        objectMapper,
        new TransactionTemplate(transactionManager),
        authProperties,
        clock);
  }
}
