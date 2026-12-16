-- Users move from configuration into the database. Configured users are inserted at startup
-- when missing (see UserAuthenticationService); after that the database is the source of truth.
CREATE TABLE users (
    id                   VARCHAR(100) NOT NULL,
    email                VARCHAR(320) NOT NULL,
    display_name         VARCHAR(200) NOT NULL,
    password_hash        VARCHAR(100) NOT NULL,
    active               BOOLEAN      NOT NULL,
    password_changed_at  TIMESTAMP    NOT NULL,
    created_at           TIMESTAMP    NOT NULL,
    updated_at           TIMESTAMP    NOT NULL,
    CONSTRAINT pk_users PRIMARY KEY (id),
    CONSTRAINT uk_users_email UNIQUE (email)
);

-- Refresh tokens, stored as SHA-256 hashes, so sessions survive restarts and any copy of
-- device-api can renew them.
CREATE TABLE refresh_tokens (
    token_hash  VARCHAR(64)  NOT NULL,
    user_id     VARCHAR(100) NOT NULL,
    expires_at  TIMESTAMP    NOT NULL,
    revoked     BOOLEAN      NOT NULL,
    created_at  TIMESTAMP    NOT NULL,
    CONSTRAINT pk_refresh_tokens PRIMARY KEY (token_hash)
);
CREATE INDEX idx_refresh_tokens_user ON refresh_tokens (user_id);
CREATE INDEX idx_refresh_tokens_expires ON refresh_tokens (expires_at);

-- Audit events waiting to be copied into the platform audit trail (public.audit_events, owned by
-- firmware-api). Written in the same transaction as the change they describe; AuditRelay copies
-- and then deletes them.
CREATE TABLE audit_outbox (
    id             VARCHAR(36)   NOT NULL,
    occurred_at    TIMESTAMP     NOT NULL,
    actor          VARCHAR(320)  NOT NULL,
    actor_name     VARCHAR(200),
    ip_address     VARCHAR(64),
    source         VARCHAR(50)   NOT NULL,
    action         VARCHAR(100)  NOT NULL,
    resource_type  VARCHAR(50)   NOT NULL,
    resource_id    VARCHAR(320)  NOT NULL,
    resource_name  VARCHAR(320),
    details        TEXT          NOT NULL,
    CONSTRAINT pk_audit_outbox PRIMARY KEY (id)
);
CREATE INDEX idx_audit_outbox_occurred ON audit_outbox (occurred_at);
