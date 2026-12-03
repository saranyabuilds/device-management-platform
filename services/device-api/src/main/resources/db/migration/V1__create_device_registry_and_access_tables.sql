-- Device registry: one row per registered hardware device.
CREATE TABLE devices (
    id                              VARCHAR(36)  NOT NULL,
    serial_number                   VARCHAR(255) NOT NULL,
    device_model                    VARCHAR(255) NOT NULL,
    firmware_version                VARCHAR(255) NOT NULL,
    customer_id                     VARCHAR(255) NOT NULL,
    location                        VARCHAR(255),
    status                          VARCHAR(255) NOT NULL,
    registration_status             VARCHAR(50)  NOT NULL,
    onboarding_status               VARCHAR(50)  NOT NULL,
    connectivity_status             VARCHAR(50)  NOT NULL,
    last_seen_at                    TIMESTAMP,
    certificate_id                  VARCHAR(100),
    certificate_issuer_id           VARCHAR(255),
    certificate_issuer_name         VARCHAR(255),
    certificate_subject             VARCHAR(512),
    certificate_fingerprint_sha256  VARCHAR(64),
    certificate_issued_at           TIMESTAMP,
    certificate_expires_at          TIMESTAMP,
    certificate_status              VARCHAR(50),
    created_at                      TIMESTAMP    NOT NULL,
    updated_at                      TIMESTAMP    NOT NULL,
    CONSTRAINT pk_devices PRIMARY KEY (id),
    CONSTRAINT uk_devices_serial_number UNIQUE (serial_number),
    CONSTRAINT uk_devices_certificate_id UNIQUE (certificate_id)
);

-- Default inventory ordering (newest first).
CREATE INDEX idx_devices_created_at ON devices (created_at);
-- Heartbeat timeout sweep: ONLINE devices whose last heartbeat is older than the cutoff.
CREATE INDEX idx_devices_connectivity_last_seen ON devices (connectivity_status, last_seen_at);

-- Access control roles. System roles are re-seeded from code on startup;
-- custom roles are created through the roles API.
CREATE TABLE roles (
    id           VARCHAR(100)  NOT NULL,
    name         VARCHAR(100)  NOT NULL,
    description  VARCHAR(1000),
    active       BOOLEAN       NOT NULL,
    system_role  BOOLEAN       NOT NULL,
    created_at   TIMESTAMP     NOT NULL,
    updated_at   TIMESTAMP     NOT NULL,
    CONSTRAINT pk_roles PRIMARY KEY (id)
);

CREATE TABLE role_permissions (
    role_id     VARCHAR(100) NOT NULL,
    permission  VARCHAR(50)  NOT NULL,
    CONSTRAINT pk_role_permissions PRIMARY KEY (role_id, permission),
    CONSTRAINT fk_role_permissions_role FOREIGN KEY (role_id) REFERENCES roles (id) ON DELETE CASCADE
);

-- Role assignments made through the users API. Users themselves are defined in
-- configuration; a user with no rows here keeps the roles from configuration.
CREATE TABLE user_role_assignments (
    user_id  VARCHAR(100) NOT NULL,
    role_id  VARCHAR(100) NOT NULL,
    CONSTRAINT pk_user_role_assignments PRIMARY KEY (user_id, role_id),
    CONSTRAINT fk_user_role_assignments_role FOREIGN KEY (role_id) REFERENCES roles (id)
);
