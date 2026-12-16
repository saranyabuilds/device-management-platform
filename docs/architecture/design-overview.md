# Device Management Platform — Design Overview and Low-Level Design

Last updated: 2026-12-16

> This file is the source of truth for the platform's design. Update it in the same commit as any change to behaviour, APIs, data model, configuration, deployment or the improvement list. See "Keeping this document current" at the end.

## Summary

The Device Management Platform registers IoT devices, signs and distributes firmware, rolls out over-the-air (OTA) updates in stages with automatic rollback, and monitors the fleet through live telemetry. It runs end to end today as a demo: 10 simulated devices on one Google Cloud server, reachable over HTTPS.

| Area                               | What it does                                                         | Built with                          |
| ---------------------------------- | -------------------------------------------------------------------- | ----------------------------------- |
| Device registry and access control | Registers devices, takes heartbeats, signs users in, enforces roles  | Spring Boot (device-api)            |
| Firmware management                | Uploads, signs, approves, verifies and serves firmware               | NestJS (firmware-api), MinIO (S3)   |
| OTA campaigns                      | Staged rollouts, auto-pause on errors, automatic and manual rollback | NestJS (firmware-api), MQTT         |
| Telemetry and alerts               | Online count, firmware distribution, battery and temperature alerts  | NestJS (telemetry-api), MQTT, Kafka |
| Admin portal                       | One web app for operators                                            | Angular 21                          |
| Device simulator                   | A fleet of virtual devices with fault injection                      | Node.js (device-simulator)          |
| Observability                      | Metrics, dashboards, logs, traces                                    | Prometheus, Grafana, Loki, Jaeger   |
| Deployment                         | Local Docker Compose; one-server Google Cloud demo                   | Docker, Caddy, gcloud               |

The code lives in one Nx monorepo (pnpm, Node 22) with a separate Maven project for device-api. It is demo-ready, not production-ready: the main gaps are managed data stores with backups and high availability in practice. The last section ranks them.

## Architecture

Three services share one sign-in system and one database server: device-api owns devices and users, firmware-api owns firmware and campaigns, telemetry-api owns the fleet view. Browsers reach them through Caddy; devices reach them through the MQTT broker.

```mermaid
flowchart LR
  browser[Browser] --> caddy[Caddy HTTPS]
  caddy --> portal[Admin portal]
  caddy --> device[device-api :8080]
  caddy --> firmware[firmware-api :3001]
  caddy --> telemetry[telemetry-api :3002]
  firmware -->|find target devices| device
  firmware --> minio[(MinIO)]
  device --> pg[(Postgres)]
  firmware --> pg
  telemetry --> pg
  telemetry <--> kafka[(Kafka)]
  firmware <-->|OTA commands and acks| mqtt[(Mosquitto MQTT)]
  telemetry <--|heartbeat and telemetry| mqtt
  devices[Devices / simulator] <--> mqtt
  devices -->|download firmware| minio
  devices -->|register, heartbeat| device

  classDef svc fill:#dbeafe,stroke:#2563eb;
  class device,firmware,telemetry svc;
```

The blue boxes are the platform's own services; the rest is infrastructure. firmware-api calls device-api to find the devices a campaign targets; devices fetch firmware from MinIO with the URL in their OTA command.

| Layer         | Technology                                                                                      | Version                  |
| ------------- | ----------------------------------------------------------------------------------------------- | ------------------------ |
| Web app       | Angular, TypeScript                                                                             | 21                       |
| Node services | NestJS on Node.js                                                                               | Node 22                  |
| Java service  | Spring Boot, Flyway, Spring Security                                                            | Spring Boot 3.5, Java 17 |
| Workspace     | Nx monorepo, pnpm                                                                               | pnpm 9.15                |
| Messaging     | Mosquitto (MQTT), Kafka                                                                         |                          |
| Storage       | Postgres, MinIO                                                                                 |                          |
| Edge          | Caddy                                                                                           | 2.8                      |
| Observability | Prometheus, Grafana, Loki, Promtail, Jaeger                                                     |                          |
| CI            | GitHub Actions: lint, unit tests, affected builds, Maven tests, end-to-end tests, security scan |                          |

## Device registry and access control (device-api)

device-api is the system of record for devices and users: it registers devices, records heartbeats, marks silent devices offline, and issues the JWTs every other service trusts. It is a Spring Boot service on port 8080, backed by Postgres with Flyway migrations.

### Components

| Component                                             | Responsibility                                                                                                                                                                              |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DeviceController, DeviceServiceImpl                   | Register, list, filter, export and profile devices; ingest heartbeats                                                                                                                       |
| DeviceCertificateAuthority                            | The device CA (EC P-256, 10 years): issues device certificates, the broker's server certificate and the revocation list; asks the broker to disconnect revoked devices                      |
| CloudKmsCaKeyStore, CloudKmsClient                    | Signs with the CA key in Cloud KMS: sends the SHA-256 digest, checks CRC32C checksums and verifies each signature before using it. FileCaKeyStore keeps a key file instead, for development |
| DeviceCertificateService, DeviceCertificateController | Issue, reissue and revoke a device's certificate; publish the revocation list                                                                                                               |
| DeviceTokenVerifier, DeviceTokenAuthenticationFilter  | Checks device-signed tokens (`Authorization: Device <jwt>`) against the device's current certificate                                                                                        |
| DeviceHeartbeatScheduler                              | Runs every heartbeat timeout (default 5 min) and marks devices with no recent heartbeat offline                                                                                             |
| AuthController, JwtTokenService                       | Login, refresh, logout, current user, change own password; HMAC-signed access tokens (15 min)                                                                                               |
| ActiveUserTokenValidator                              | Refuses an access token whose user is deactivated or removed, or that was issued before the user's last password change                                                                     |
| RefreshTokenStore                                     | Refresh tokens (7 days) in table `refresh_tokens`, stored as SHA-256 hashes, claimed atomically and rotated on every refresh; expired rows deleted daily                                    |
| UserAuthenticationService                             | Users in table `users`, passwords hashed with BCrypt and checked against the password policy; the configured users are created on first start only                                          |
| UserManagementService                                 | Add users, rename, activate and deactivate them, reset passwords, assign roles; every change audited                                                                                        |
| AuditTrail, AuditRelay                                | Writes sign-ins, user, role and device events to `audit_outbox` in the same transaction as the change; the relay copies them into the shared `audit_events` every 5 s                       |
| RoleManagementService, AccessManagementController     | Roles, permissions and user role assignments, stored in the database                                                                                                                        |
| CorrelationIdFilter                                   | Adds `X-Correlation-ID` to every request and log line                                                                                                                                       |
| SecurityConfig                                        | JWT resource server, role checks, CORS (allowed origins set by `app.cors.allowed-origins`)                                                                                                  |

### API

| Method and path                                            | Permission                         | Purpose                                                                                   |
| ---------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------- |
| POST /api/v1/auth/login, /refresh, /logout                 | none                               | Sign in, renew, sign out                                                                  |
| GET /api/v1/auth/me                                        | signed in                          | Current user and permissions                                                              |
| POST /api/v1/auth/password                                 | signed in                          | Change own password (needs the current one); ends every other session, returns new tokens |
| POST /api/v1/devices                                       | DEVICE_WRITE                       | Register a device; with `publicKeyPem`, also issue its certificate                        |
| POST /api/v1/devices/{serial}/heartbeat                    | DEVICE_WRITE, or the device itself | Record a heartbeat; sets firmware version and last-seen time                              |
| POST /api/v1/devices/{serial}/certificate                  | DEVICE_WRITE                       | Issue a certificate for the device's public key; replaces (and revokes) the current one   |
| DELETE /api/v1/devices/{serial}/certificate                | DEVICE_WRITE                       | Revoke the device's certificate; the broker disconnects it                                |
| GET /api/v1/devices/ca                                     | none                               | The device CA certificate (PEM), for devices to trust the broker                          |
| GET /api/v1/devices, /export, /{serial}, /{serial}/profile | DEVICE_READ                        | Inventory, CSV export, detail, profile                                                    |
| GET /api/v1/users                                          | USER_READ                          | Users, their roles and whether they are active                                            |
| POST /api/v1/users                                         | USER_WRITE                         | Add a user with a password and roles (409 if the email is taken)                          |
| PATCH /api/v1/users/{id}                                   | USER_WRITE                         | Rename, activate or deactivate; deactivating ends the user's sessions at once             |
| POST /api/v1/users/{id}/password                           | USER_WRITE                         | Reset a password; ends the user's sessions                                                |
| PUT /api/v1/users/{id}/roles                               | ROLE_MANAGE                        | Assign roles                                                                              |
| GET /api/v1/roles, /permissions                            | ROLE_MANAGE or USER_READ           | Roles and permissions, for the user screens                                               |
| POST, PUT /api/v1/roles                                    | ROLE_MANAGE                        | Create and change roles                                                                   |

A user can create, change, reset or assign roles to another user only if they hold every permission that user has, or would have afterwards (403 otherwise), so an Admin cannot reset a Super Admin's password or grant permissions they lack. Nobody can deactivate themselves.

### Data model

- **devices**: serial number (unique, 6 to 64 characters, `^[A-Z0-9][A-Z0-9-]*$`), model, firmware version, customer, location, status, registration, onboarding and connectivity status, last-seen time, and its current certificate (ID = hex serial, subject, validity, status, PEM).
- **device_certificate_revocations**: every revoked certificate (ID, device serial, revoked time, reason: revoked or superseded); the source of the revocation list.
- **users**: email (unique), display name, BCrypt hash, active flag, `password_changed_at`. **refresh_tokens**: token hash, user, expiry, revoked flag.
- **audit_outbox**: device-api's audit events waiting for the relay (same fields as `audit_events`).
- **roles**, **role_permissions**, **user_role_assignments**: four system roles (SUPER_ADMIN, ADMIN, OPERATOR, VIEWER) over thirteen permissions. device-api enforces DEVICE_READ, DEVICE_WRITE, USER_READ, USER_WRITE and ROLE_MANAGE; firmware-api and telemetry-api enforce AUDIT_READ, FIRMWARE_READ, FIRMWARE_WRITE, CAMPAIGN_READ, CAMPAIGN_WRITE, RELEASE_APPROVE, SIGNING_KEY_MANAGE and TELEMETRY_READ. System roles are re-applied at every startup, so new permissions reach existing databases without a migration.

| Role        | Permissions                                                                                                                                        |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Super Admin | All                                                                                                                                                |
| Admin       | All except ROLE_MANAGE                                                                                                                             |
| Operator    | DEVICE_READ, DEVICE_WRITE, FIRMWARE_READ, FIRMWARE_WRITE, CAMPAIGN_READ, CAMPAIGN_WRITE, TELEMETRY_READ: runs releases, but an Admin approves them |
| Viewer      | DEVICE_READ, FIRMWARE_READ, CAMPAIGN_READ, TELEMETRY_READ                                                                                          |

### Key flows

1. **Sign-in**: the email and password are checked against the BCrypt hash (an unknown email costs the same time as a wrong password); inactive users are refused. The service returns a 15-minute access token and a 7-day refresh token, and records LOGIN or LOGIN_FAILED. The portal refreshes before expiry.
2. **Heartbeat**: a device posts its firmware version with a token it signed itself; device-api updates `last_seen_at` and sets the device online.
3. **Offline detection**: the scheduler marks every device whose last heartbeat is older than the timeout as offline.

### Design notes

- Users, sessions and role assignments are in Postgres, so any number of device-api copies can serve sign-ins and a restart signs nobody out. The users in configuration (`ADMIN_USER_PASSWORD` and the others) are created on first start; after that the database is authoritative, so a password changed in the portal is not reset by a restart.
- A password change, reset or deactivation revokes the user's refresh tokens and, through ActiveUserTokenValidator, their access tokens issued before it.
- device-api writes its audit events to its own schema (`audit_outbox`) in the same transaction as the change, so an event is never lost or recorded for a change that rolled back. AuditRelay (`app.audit.relay-enabled`, `app.audit.relay-interval`) moves them into firmware-api's `audit_events` with `FOR UPDATE SKIP LOCKED`, so several copies can relay without duplicates; it waits until firmware-api has created that table.
- A device's identity is its own key pair, which never leaves the device. device-api signs its public key into a certificate (CN = serial, client-auth only, 365 days). Registering without a key leaves the device without a certificate, so it cannot reach the broker.
- Device tokens are ES256 (or RS256) JWTs signed with the device key: subject = serial, audience `device-api`, lifetime at most 10 minutes (`DEVICE_TOKEN_MAX_LIFETIME`). They are accepted only for the device's own heartbeat and only while its certificate is valid.
- The CA private key is in Cloud KMS when `DEVICE_CA_KMS_KEY` names a key version (the cloud deployment, HSM protection): device-api sends KMS a digest and gets a signature back, so nobody can copy the key, and only the server's service account (role `cloudkms.signerVerifier` on that key alone) can sign. device-api gets access tokens from the metadata server. With `DEVICE_CA_KMS_KEY` empty, the key is a file `ca.key` in `DEVICE_CA_KEY_DIR` (mode 0600), for development and tests. The CA certificate is kept in `DEVICE_CA_KEY_DIR` either way.
- At startup device-api checks that the key belongs to the CA certificate and signs a test value. It refuses to start, rather than create a new CA, when the certificate is there but the key is missing or different, because a new CA would invalidate every device certificate.
- device-api writes `ca.crt`, `crl.pem`, `broker.crt` and `broker.key` to `DEVICE_CA_PUBLISH_DIR` for the broker; the broker certificate names `DEVICE_CA_BROKER_HOSTNAMES` and is renewed 30 days before expiry. The revocation list is valid for 7 days (`DEVICE_CA_CRL_VALIDITY`) and is rewritten when a certificate is revoked or the list is past half its validity, checked at startup and daily (`DEVICE_CA_CRL_REFRESH_CRON`).

### MQTT broker access

| Listener | Who                 | How they sign in                                                 | Allowed topics                                                                                                                                                                                                                                                                |
| -------- | ------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1883     | Services (internal) | User name and password; no anonymous access                      | firmware-api: send `devices/+/ota/update`, `ota/dead-letter/#`, read acks; telemetry-api: read heartbeat and telemetry; exporter: `$SYS/#`. Services subscribe through shared subscriptions (`$share/<MQTT_SHARED_GROUP>/...`), so each message goes to one copy of a service |
| 8883     | Devices             | TLS 1.2+ with a client certificate from the device CA; user = CN | Its own topics only: read `devices/{serial}/ota/update`; send `devices/{serial}/telemetry`, `devices/{serial}/heartbeat`, `campaigns/+/devices/{serial}/ack`                                                                                                                  |

The broker (`infra/mosquitto`) builds its password file from `MQTT_*_PASSWORD` at startup and waits for device-api to publish the CA files. On the device listener the client ID is always the certificate's serial number (`use_username_as_clientid`), so each device has exactly one session.

Revoking or replacing a certificate cuts off only that device, within about 5 seconds, without restarting the broker:

1. device-api adds the device to `disconnect.txt` (`<epoch ms> <serial>` per line, requests kept for an hour), then publishes the new `crl.pem`.
2. The broker's entrypoint checks `crl.pem` every `MQTT_CRL_CHECK_SECONDS` (5). When it changes, it sends the broker SIGHUP, which reloads the revocation list: the revoked certificate can no longer connect.
3. A reload does not close open connections, so the entrypoint then connects to the service listener as `session-admin` (a password made at each start) with each listed serial number as its client ID. MQTT closes the existing session with that ID, and the device's attempt to reconnect fails the certificate check. Every other device stays connected.

A replaced (superseded) certificate is handled the same way; the device reconnects with its new certificate.

## Firmware management and signing (firmware-api)

firmware-api stores every firmware build in object storage, signs it with RSA-2048 over SHA-256, and releases it to devices only after approval. It is a NestJS service on port 3001; metadata and audit logs are in Postgres, binaries in MinIO (S3-compatible).

### Components

| Component                       | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FirmwareController              | Upload, catalog, approve, download URL, verify, delete, audit log, signing-key endpoints                                                                                                                                                                                                                                                                                                                                                                                              |
| FirmwareService                 | Upload pipeline, approval rules, latest-version lookup by model, integrity check                                                                                                                                                                                                                                                                                                                                                                                                      |
| CryptoService                   | SHA-256 checksums, RSA signing and verification, key rotation                                                                                                                                                                                                                                                                                                                                                                                                                         |
| SigningKeyStore                 | Keeps signing keys in a folder (`<id>.private.pem` at mode 0600, `<id>.public.pem`, `current`), written atomically                                                                                                                                                                                                                                                                                                                                                                    |
| S3Service                       | Puts objects and issues presigned download URLs                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| FirmwareRepositoryService       | Tables `firmware_artifacts` and `firmware_audit_logs`                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| AccessControlModule (libs/auth) | Shared with telemetry-api. AuthContextMiddleware checks the device-api access token (HS256, same `JWT_SECRET`, issuer, expiry), refuses a bad or expired one with 401, and keeps the user and client address for the request. AccessGuard then denies by default: every route needs a signed-in user (401) unless marked `@Public()`, and the permission named by `@RequirePermission()` (403). In production (`NODE_ENV=production`) the service will not start without `JWT_SECRET` |
| AuditService, AuditController   | Platform audit trail: one append-only table for firmware, campaign, signing-key and export events, with filters and CSV export                                                                                                                                                                                                                                                                                                                                                        |

### API (prefix /api/v1/firmware)

| Method and path                                                    | Permission         | Purpose                                                            |
| ------------------------------------------------------------------ | ------------------ | ------------------------------------------------------------------ |
| POST /upload                                                       | FIRMWARE_WRITE     | Multipart upload (limit 500 MB) with model ID and semantic version |
| GET /catalog, /{id}, /model/{model}/latest, /model/{model}/history | FIRMWARE_READ      | Browse firmware                                                    |
| PATCH /{id}/approve                                                | RELEASE_APPROVE    | Approve for release                                                |
| GET /{id}/download-url                                             | FIRMWARE_READ      | Presigned URL; approved firmware only                              |
| GET /{id}/verify                                                   | FIRMWARE_READ      | Re-download, re-hash and re-verify the signature                   |
| DELETE /{id}                                                       | FIRMWARE_WRITE     | Delete metadata and object                                         |
| GET /{id}/audit-logs                                               | FIRMWARE_READ      | UPLOAD, SIGN, APPROVE, DOWNLOAD, DELETE entries                    |
| GET /signing-key                                                   | FIRMWARE_READ      | Current key ID and algorithm                                       |
| GET /signing-key/public-keys                                       | none (devices)     | All public keys, current and retired                               |
| POST /signing-key/rotate                                           | SIGNING_KEY_MANAGE | Rotation                                                           |

`GET /health` is also open. Every other route of the service needs a token; `apps/firmware-api/src/app/access.spec.ts` lists each route with what it needs, and fails when a route is added without an entry there.

### Upload and release flow

1. The file arrives in memory; the service computes its SHA-256 checksum.
2. CryptoService signs the bytes with the current private key and records the key ID with the signature.
3. The binary goes to bucket `firmware-artifacts`; metadata goes to Postgres with `isApproved = false`.
4. A user with RELEASE_APPROVE (Admin or Super Admin) approves it; only then are download URLs and campaigns allowed. Operators upload but cannot approve, so a release takes two people.
5. Devices download over a presigned URL, then check the checksum and the signature with the public key named by its ID.

### Signing keys

- Key source, in order: the key folder (`FIRMWARE_SIGNING_KEY_DIR`), a key in an environment variable, or a throwaway key with a startup warning.
- Rotation saves the new key before switching to it. Old public keys stay, so firmware signed before a rotation or restart still verifies.
- The cloud deployment keeps the folder on a Docker volume; the setup script prints a backup command.

### Audit trail (compliance)

Every change to firmware, campaigns and signing keys, and every sign-in, user, role and device registration change in device-api, is recorded once in `audit_events`, a table that a database trigger keeps append-only (updates and deletes are refused). Deleting a campaign or firmware build therefore keeps its history, and the deletion itself is recorded.

| Field                                     | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| occurred_at                               | Server time of the action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| actor, actor_name                         | Email and name of the signed-in user (for a failed sign-in, the email tried); `device:<serial>` for a device's own request; `system` for work a service does on its own (scheduler, device acknowledgements, rollout steps, users created from configuration)                                                                                                                                                                                                                                                                                                  |
| ip_address                                | Client address (Caddy's `X-Forwarded-For`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| source, action                            | `firmware` (UPLOAD, SIGN, APPROVE, DOWNLOAD, DELETE), `campaign` (CREATED, APPROVED, STARTED, STAGE*STARTED, STAGE_COMPLETED, PAUSED, RESUMED, CANCELLED, COMPLETED, DELETED, DEVICE_RETRIED, ROLLBACK*\*), `signing-key` (KEY_ROTATED), `audit` (EXPORTED); from device-api: `access` (LOGIN, LOGIN_FAILED, PASSWORD_CHANGED, PASSWORD_RESET, USER_CREATED, USER_UPDATED, USER_ACTIVATED, USER_DEACTIVATED, USER_ROLES_CHANGED, ROLE_CREATED, ROLE_UPDATED, ROLE_ACTIVATED, ROLE_DEACTIVATED), `device` (REGISTERED, CERTIFICATE_ISSUED, CERTIFICATE_REVOKED) |
| resource_type, resource_id, resource_name | The firmware build ("model version"), campaign name or key ID at the time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| details                                   | The action's parameters as JSON                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

- The user is read from the request context (AsyncLocalStorage set by AuthContextMiddleware), so services record the right person without passing it through every call.
- On startup, history written before this table existed (`firmware_audit_logs`, campaign `auditEntries`) is copied in once; copying again adds nothing.
- Exports are themselves audited, with the filters used and the row count.

| Method and path (prefix /api/v1/audit-logs) | Permission | Purpose                                                                                                                                                                 |
| ------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET /                                       | AUDIT_READ | Page of events, newest first: `from`, `to`, `source`, `action`, `actor`, `search` (resource, ID, user or details), `page` (from 0), `pageSize` (up to 200)              |
| GET /filters                                | AUDIT_READ | Areas, actions and users that occur, for the filter drop-downs                                                                                                          |
| GET /export                                 | AUDIT_READ | CSV with the same filters, up to 10,000 rows; header `X-Audit-Export-Truncated` says if more matched. Cells that start like a spreadsheet formula are prefixed with `'` |

## OTA campaigns, staged rollout and rollback

A campaign sends one approved firmware build to the devices that match its rules, stage by stage, and stops itself when too many devices fail. The engine lives in firmware-api (CampaignService); commands and acknowledgements travel over MQTT.

```mermaid
stateDiagram-v2
  [*] --> PendingApproval: needs approval
  [*] --> Scheduled
  PendingApproval --> Scheduled: approve
  Scheduled --> InProgress: start time passed / trigger
  InProgress --> Paused: error threshold / manual stage gate / pause
  Paused --> InProgress: resume
  InProgress --> Completed: last stage done
  Scheduled --> Cancelled: cancel
  InProgress --> Cancelled: cancel
  Paused --> Cancelled: cancel
  Completed --> [*]
  Cancelled --> [*]
```

A campaign that needs approval starts in Pending approval; otherwise it starts Scheduled. A 30-second scheduler starts campaigns whose start time has passed; with several copies of firmware-api, only the one holding the Postgres advisory lock (`pg_try_advisory_lock`) runs it.

### Data model

| Entity          | Key fields                                                                                                                                                                                                                         |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Campaign        | firmware, target models, target rules, stages, status, retry settings, metadata (`pauseOnErrorRate`, `autoRollback`, pause reason, `autoPause` trigger, `autoRollbackError`)                                                       |
| Stage           | name, device percentage, pause condition (none, error rate, success rate, duration, manual), wait time                                                                                                                             |
| Campaign device | device, stage, status (pending, scheduled, in progress, success, failed, retrying, excluded, permanently failed), previous version, failure reason                                                                                 |
| Audit entry     | CREATED, APPROVED, STARTED, PAUSED, RESUMED, STAGE_COMPLETED, COMPLETED, CANCELLED, DELETED, ROLLBACK_STARTED, ROLLBACK_COMPLETED, ROLLBACK_FAILED, and more, with the signed-in user and details; also written to the audit trail |

Tables: `ota_campaigns`, `ota_campaign_devices`, `ota_campaign_audit`. Postgres is the source of truth: every change to a campaign (an API call, a device acknowledgement, a scheduler step) runs in a transaction that locks the campaign's row (`SELECT ... FOR UPDATE`), reloads it, applies the change and writes it back, so several copies of firmware-api can work on the same campaign without losing updates. Nested changes in the same request reuse the lock (AsyncLocalStorage). Reads reload the campaign, and the in-memory copy is only a cache.

### Rollout flow

1. **Target**: firmware-api signs in to device-api with a service account and fetches the devices matching the rules (model, version, location, group, tags).
2. **Stage assignment**: devices are sorted and split by stage percentages, for example 20% pilot, then the rest.
3. **Dispatch**: for each device in the stage, it publishes to `devices/{id}/ota/update` (QoS 1, 3 attempts, then a dead-letter topic). The command carries a presigned URL, the checksum, the signature and the key ID.
4. **Acknowledge**: the device reports progress on `campaigns/{campaign}/devices/{device}/ack`: downloading, installing, success or failed.
5. **Error check**: after each acknowledgement, if failed devices divided by dispatched devices reaches `pauseOnErrorRate`, the campaign pauses and stores the trigger (failed, dispatched, threshold) in `metadata.autoPause`. The pause reason is rebuilt from it whenever more results arrive, so it states both the trigger and the counts now (for example after devices that were already installing finish). Reasons stored in the older text format are parsed and rebuilt on startup.
6. **Stage gate**: when every device in a stage is done, the next stage starts, or the campaign pauses for an operator if the stage's condition is manual.
7. **Complete**: when the last stage finishes, the campaign is Completed.

### Rollback

- **Automatic**: with `autoRollback` on, an auto-pause also rolls back the failed devices.
- **Manual**: POST /campaigns/{id}/rollback, for all failed devices or a chosen list.
- The target is the newest approved build for the same model older than the campaign's version. It is sent as a normal OTA command; each device's result is audited as ROLLBACK_COMPLETED or ROLLBACK_FAILED.
- With no older approved build, rollback is refused with a clear message.

### API (prefix /api/v1/campaigns)

Create, update, list, get, delete; approve, trigger, pause, resume, cancel; retry and roll back failed devices; acknowledge a device by HTTP; read the audit trail and the report.

The rollout settings `pauseOnErrorRate` (0 to 100, 0 is off), `retryAttempts`, `enableAutoRetry` and `retryDelaySeconds` can be sent at the top level of a create or update request or inside `metadata`; the service stores them in `metadata`, and refuses with 400 a setting given both ways with different values or out of range.

Reading (list, get, audit, report) needs CAMPAIGN_READ; approving needs RELEASE_APPROVE; everything else, including the HTTP acknowledgement, needs CAMPAIGN_WRITE. Devices acknowledge over MQTT, not HTTP.

## Telemetry, fleet summary and alerts (telemetry-api)

telemetry-api turns device heartbeats and metrics into the fleet view: online count, firmware distribution, health alerts and a recent-events feed. It is a NestJS service on port 3002 that reads MQTT, stores history in Postgres and shares events on Kafka.

### Inputs and outputs

| Channel                                                  | Direction  | Detail                                                                                                                                                                                  |
| -------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MQTT `devices/+/heartbeat`, `devices/+/telemetry`        | In         | QoS 1; device ID taken from the topic                                                                                                                                                   |
| POST /api/v1/telemetry                                   | In         | Same event shape over HTTP, for tools and tests; needs DEVICE_WRITE                                                                                                                     |
| Kafka `device.telemetry`                                 | In and out | Publishes each ingested event with header `source: telemetry-api`; consumes events from other producers and skips its own                                                               |
| Postgres `device_telemetry`                              | Store      | One row per event, indexed by device and time; rows older than 30 days (`TELEMETRY_RETENTION_DAYS`) deleted hourly                                                                      |
| Postgres `device_state`                                  | Store      | Latest value of each metric per device (merged, JSONB) and the server time of its last heartbeat                                                                                        |
| Postgres `device_alerts`                                 | Store      | Health alerts with their state; resolved alerts older than 90 days (`ALERT_RETENTION_DAYS`) deleted hourly                                                                              |
| GET /api/v1/telemetry/summary                            | Out        | Fleet summary for the dashboard; needs TELEMETRY_READ                                                                                                                                   |
| GET /api/v1/telemetry/devices/{id}                       | Out        | One device's history; needs TELEMETRY_READ                                                                                                                                              |
| GET /api/v1/telemetry/alerts                             | Out        | Alerts, newest first, filtered by `status` (ACTIVE, the default, for open and acknowledged; OPEN, ACKNOWLEDGED, RESOLVED or ALL), `deviceId`, `limit` (up to 500); needs TELEMETRY_READ |
| POST /api/v1/telemetry/alerts/{id}/acknowledge, /resolve | In         | Acknowledge or close an alert, with an optional `note`; needs DEVICE_WRITE                                                                                                              |
| Webhook `ALERT_WEBHOOK_URL`                              | Out        | Posts each alert opened and resolved as JSON (`text`, `event`, `alert`), which a Slack or Teams incoming webhook accepts; the text links to `ALERT_PORTAL_URL`/alerts                   |

### Fleet summary logic

- **Online**: a device is online if its last heartbeat arrived within 90 seconds (`TELEMETRY_ONLINE_WINDOW_SECONDS`), measured on the server clock.
- **Firmware distribution**: count of devices per latest reported version.
- **Latest state**: the last known value of each metric per device, so a heartbeat without battery data does not erase the last battery reading.
- **Recent telemetry**: the newest 50 events, kept in a list that is updated as each reading arrives, so a summary request does no sorting and stays fast however much history is held.

### Alert rules

| Rule             | Condition               | Severity |
| ---------------- | ----------------------- | -------- |
| BATTERY_CRITICAL | Battery below 20%       | Critical |
| BATTERY_LOW      | Battery 20% to 30%      | Warning  |
| TEMPERATURE_HIGH | Temperature above 75 °C | Critical |
| CPU_HIGH         | CPU above 90%           | Warning  |
| MEMORY_HIGH      | Memory above 90%        | Warning  |

The rules are checked on every reading. When a condition starts, an alert opens (OPEN) and the webhook is called; a person can acknowledge it (ACKNOWLEDGED: someone is on it) or resolve it. When the readings return to normal, it resolves by itself (`resolvedBy` = `system`). A device has at most one active alert per rule (a unique index), so copies of telemetry-api reading the same device cannot open duplicates; an alert resolved by hand while the condition persists opens again on the next reading. The dashboard shows active alerts; the Alerts page lists and manages all of them.

### Design notes

- With a database (`TELEMETRY_DATABASE_URL`), the summary, history and alerts are read from Postgres, so any copy of the service answers the same and a restart loses nothing. Without one (tests, quick local runs), the same stores are kept in memory, with the last 1,000 readings per device (`TELEMETRY_MEMORY_RECORDS`).
- HTTP access uses the same AccessControlModule as firmware-api (libs/auth): every route except `/health` needs a device-api token, so telemetry-api also needs `JWT_SECRET`.
- An earlier version consumed its own Kafka messages in a loop; the source header now prevents that.
- MQTT messages arrive through a shared subscription, so each reading is processed by one copy of the service.
- Kafka is optional for ingestion: the service starts without it, creates `device.telemetry` if the cluster does not have it yet, and retries every 15 s until Kafka is reachable. A failed publish is logged and does not fail the reading, which is already stored. (Before, a new Kafka cluster without the topic stopped the service from starting.)

## Admin portal

The admin portal is the single screen for operators: sign in, watch the fleet, manage firmware and run campaigns. It is an Angular 21 app (standalone components, zoneless change detection) served by nginx in production and calling the APIs on its own address under `/api/v1`.

### Pages

| Route                       | Page                                                                                                                          | Access         | Data source             |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | -------------- | ----------------------- |
| /login                      | Sign-in                                                                                                                       | Public         | device-api auth         |
| /dashboard                  | Online count, firmware distribution, active alerts (acknowledged ones marked), recent telemetry; refreshes every 5 s          | Signed in      | telemetry-api summary   |
| /alerts                     | Device alerts by status (active, open, acknowledged, resolved, all); acknowledge and resolve with a note; refreshed on demand | TELEMETRY_READ | telemetry-api alerts    |
| /devices, /devices/{serial} | Inventory with filters and export; device profile                                                                             | DEVICE_READ    | device-api              |
| /firmware                   | Upload, approve, verify, download, rotate signing key                                                                         | FIRMWARE_READ  | firmware-api            |
| /ota-updates, /{id}         | Campaign list and live detail with stages, devices and activity; refreshes every 2 s                                          | CAMPAIGN_READ  | firmware-api campaigns  |
| /ota-updates/new            | Create form                                                                                                                   | CAMPAIGN_WRITE | firmware-api campaigns  |
| /users                      | Users and roles: add a user, activate or deactivate, reset a password (USER_WRITE); assign and edit roles (ROLE_MANAGE)       | USER_READ      | device-api              |
| /audit-logs                 | Audit trail with date, area, action, user and text filters; expandable details (address, entry ID, JSON); CSV export          | AUDIT_READ     | firmware-api audit-logs |
| /settings                   | Account (roles, permissions), change password, and environment (name, build, API path)                                        | Signed in      | device-api auth         |

### Core services

- **AuthService**: signs in, stores the session in local storage, refreshes the access token before it expires, signs out.
- **Auth interceptor**: adds `Authorization: Bearer <token>` to API calls, except sign-in, refresh and sign-out.
- **Error interceptor**: signs the user out on a 401 from any API other than the auth endpoints, and shows notifications for other errors. Background polling calls pass `silent: true` (the `SILENT_ERRORS` request context), so a failed poll shows no pop-up; the page shows its own connection state instead.
- **Auth guard**: sends signed-out users to /login and checks a route's permission.
- **Actions by permission**: pages hide what the user cannot do: upload (FIRMWARE_WRITE), approve a build or campaign (RELEASE_APPROVE), rotate the signing key (SIGNING_KEY_MANAGE), and create or control campaigns (CAMPAIGN_WRITE). The APIs enforce the same rules.
- **ApiService**: one wrapper over HttpClient with the base URL from the environment.
- **Shared UI** (`shared/ui`): page header with breadcrumbs, KPI card, status badge, state panel (empty, error, info), confirm dialog, relative-time pipe.
- **Navigation**: the sidebar is grouped into Fleet, Software and Administration (`nav.config.ts`); the top bar shows the environment name (Local or Demo) from the environment file.

### Design notes

- Live pages poll instead of using push updates; this is simple but puts a steady load on the APIs, about one summary request every 5 seconds per open dashboard.
- Unit tests cover the core services, routes, shared UI, the dashboard, devices, campaign, users, alerts and settings pages; the firmware and create-campaign pages have none. The end-to-end suite (see Testing) exercises the APIs behind them.

## Device simulator (OTA agent fleet)

The device simulator stands in for real hardware: it runs a fleet of virtual devices that register, report telemetry, install OTA updates and fail on demand. It is a Node.js tool in `tools/device-simulator`, started with `pnpm simulate:ota` or as a container.

### Device lifecycle

1. **Register**: each device (serial `SIM-<MODEL>-001` and up) is created in device-api, or reused with the version the registry already has.
2. **Identity**: each device keeps a P-256 key in the credentials folder (`OTA_AGENT_CREDENTIALS_DIR`, default `.device-simulator/credentials`). It reuses its certificate while it is current and matches the registry, and otherwise asks device-api for a new one. The simulator signs in (operator account) only to register devices and request certificates.
3. **Report**: each device has its own MQTT connection on the TLS listener (`mqtts://localhost:8883` by default). Heartbeats every 15 s to device-api over HTTP, signed with the device key, and to `devices/{serial}/heartbeat` over MQTT; readings (battery, temperature, CPU, memory) every 5 s to `devices/{serial}/telemetry`.
4. **Update**: on a command from `devices/{serial}/ota/update`, the device downloads the file, checks the SHA-256 checksum and the RSA signature against the public key fetched from firmware-api, waits a simulated install time, and acknowledges each step.
5. **Report the result**: success sets the new version; a failure reports the reason and keeps the old version.

### Settings

| Option                         | Default         | Purpose                                                             |
| ------------------------------ | --------------- | ------------------------------------------------------------------- |
| --count                        | 10              | Number of devices                                                   |
| --model                        | SENSOR-HUB-X1   | Model ID; must match the firmware                                   |
| --firmware-version             | 1.0.0           | Starting version                                                    |
| --fail-versions                | none            | Versions that always fail, for rollback demos (the demo uses 2.2.0) |
| --fail-rate                    | 0               | Random failure chance, in percent                                   |
| --install-time                 | short range     | Simulated install duration, for example 2s-6s                       |
| --control-port, --control-host | 3010, 127.0.0.1 | Local control page for faults                                       |

### Fault injection

The control page switches faults on per device, or on the next healthy one: battery drops to 12% (critical alert), temperature rises to 82 °C (critical), CPU jumps to 96% (warning), or the device goes offline. A recover action clears them.

## Observability (Prometheus, Grafana, Loki, Jaeger)

Every service exports metrics and traces, Prometheus alert rules watch the services and the fleet, and Alertmanager sends what fires to a chat webhook. Configuration lives in `infra/observability`.

| Tool               | What it collects                            | Sources                                                                                                         |
| ------------------ | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Prometheus         | Metrics, scraped every 15 s; alert rules    | device-api (Spring Actuator), firmware-api and telemetry-api (`/metrics`), Kafka exporter, MQTT broker exporter |
| Alertmanager       | Groups and sends Prometheus alerts          | Posts to `ALERT_WEBHOOK_URL` (Slack-compatible); with no URL set it keeps alerts on its own page only           |
| Grafana            | Dashboards over Prometheus, Loki and Jaeger | Four dashboards (below)                                                                                         |
| Loki with Promtail | Container logs, searchable with LogQL       | All containers; device-api logs are JSON with trace ID and correlation ID                                       |
| Jaeger             | Distributed traces                          | device-api, firmware-api and telemetry-api (OpenTelemetry over OTLP HTTP), including their Postgres queries     |

### Node service instrumentation (libs/observability)

- **Metrics**: `MetricsModule.forApplication(name)` serves `GET /metrics` (open, outside `/api/v1`) with Node.js process metrics and `http_server_requests_seconds`, a histogram labelled with method, route pattern (`uri`, so IDs do not create new series), status and outcome: the same name and labels as Spring, so one dashboard query covers all three services.
- **Business metrics**: firmware-api `ota_commands_published_total{kind}`, `ota_device_results_total{status,rollback}`, `ota_campaigns{status}`; telemetry-api `telemetry_messages_total{kind,source}`, `telemetry_devices{state}`, `device_alerts_active{severity}`.
- **Traces**: `src/instrumentation.ts` in each service starts the OpenTelemetry SDK before Nest loads (HTTP, Express, Nest and pg instrumentation), when `TRACING_ENABLED=true`; spans go to `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, sampled by `TRACING_SAMPLING_PROBABILITY`. Health and metrics requests are not traced.
- device-api publishes latency histograms (`management.metrics.distribution.percentiles-histogram.http.server.requests`), so p95 panels and the latency alert work for it too.

### Dashboards

- **Platform Services**: up, requests per second, p95 latency, 5xx rate, slowest routes, memory and event-loop lag for the three services.
- **Device API Service Health**: JVM heap, CPU, HTTP request rate, error rate and p95 latency.
- **OTA Campaign Health**: MQTT messages, subscriptions and connections; campaigns by status, OTA commands sent, device results, devices online and active alerts.
- **Kafka**: brokers, topics, messages in per topic, consumer lag by group, under-replicated partitions.

### Alert rules (Prometheus)

| Alert               | Fires when                                                                                  | Severity |
| ------------------- | ------------------------------------------------------------------------------------------- | -------- |
| ServiceDown         | A service, the broker or Kafka cannot be scraped for 2 minutes                              | Critical |
| HighServerErrorRate | More than 5% of a service's requests answer 5xx for 5 minutes (with at least 0.1 request/s) | Critical |
| SlowRequests        | A service's p95 latency is above 1 s for 10 minutes                                         | Warning  |
| NoDevicesConnected  | The broker has 3 clients or fewer (only the services) for 5 minutes                         | Critical |
| FleetMostlyOffline  | Fewer than half the reporting devices sent a heartbeat recently, for 5 minutes              | Warning  |
| OtaUpdatesFailing   | 3 or more devices reported a failed update in 15 minutes                                    | Warning  |
| KafkaConsumerLag    | A consumer group is more than 1,000 messages behind for 10 minutes                          | Warning  |

Device health alerts (battery, temperature) are a separate, per-device mechanism in telemetry-api; see its section.

### Access

Locally the tools run on ports 3000 (Grafana), 9090 (Prometheus), 9093 (Alertmanager, `ALERTMANAGER_PORT`), 3100 (Loki) and 16686 (Jaeger). In the cloud deployment they are bound to the server's loopback address and reached through `deploy/gcp/tunnel.sh` (SSH tunnel), so none is exposed to the internet.

### Example queries

- Heartbeats arriving: `{service="device-api"} |= "Heartbeat received"` in Loki.
- Error rate by service: `sum by (application) (rate(http_server_requests_seconds_count{status=~"5.."}[5m]))` in Prometheus.
- p95 latency by route: `histogram_quantile(0.95, sum by (le, application, uri) (rate(http_server_requests_seconds_bucket[5m])))`.

## Deployment (local and Google Cloud)

The platform runs on a developer laptop for development and on one Google Cloud server for demos, where all 19 parts run as containers under Docker Compose.

### Local

- Infrastructure (Postgres, Redis, Kafka, Mosquitto, MinIO, the observability tools) runs in Docker Compose.
- The apps run from source with Nx (`pnpm start:firmware-api`, `start:telemetry-api`, `start` for the portal) and Maven for device-api; settings come from `.env.local` files that git ignores.

### Google Cloud demo

| Item           | Choice                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server         | One e2-standard-2 VM (2 vCPU, 8 GB), Ubuntu 24.04, 30 GB disk, 4 GB swap, us-central1-a                                                                                                                                                                                                                                                                                                                                                                   |
| Address        | Static IP; site name `<ip-with-dashes>.sslip.io`                                                                                                                                                                                                                                                                                                                                                                                                          |
| HTTPS          | Caddy reverse proxy with automatic Let's Encrypt certificates                                                                                                                                                                                                                                                                                                                                                                                             |
| Open ports     | 80 and 443; SSH (22) from the project's default firewall rule                                                                                                                                                                                                                                                                                                                                                                                             |
| Secrets        | Generated on first run into `/opt/dmp-demo/demo.env` (mode 600): JWT secret (shared by device-api, firmware-api and telemetry-api), user passwords, MinIO keys, MQTT service passwords (added to an existing file if missing)                                                                                                                                                                                                                             |
| Device CA      | CA key in Cloud KMS: key `device-ca` in key ring `<vm>` (region of the server), HSM protection, only the server's service account `<vm>-device-ca` may sign with it, and the server runs as that account. Docker volume `device_ca` holds the CA certificate (device-api only); `device_ca_public` (certificate, revocation list, broker key, disconnect list) is mounted read-only into the broker. `CA_KMS=off` keeps a key file in `device_ca` instead |
| Browser origin | device-api allows the site address through `APP_CORS_ALLOWED_ORIGINS`                                                                                                                                                                                                                                                                                                                                                                                     |
| Signing keys   | Docker volume `firmware_keys`                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Simulator      | Signs in as the operator; device keys and certificates in volume `simulator_credentials`; connects to `mqtts://mqtt:8883`                                                                                                                                                                                                                                                                                                                                 |
| Memory limits  | Jaeger keeps at most 20,000 traces, capped at 768 MB; without it, Jaeger grew to 5.6 GB in 3 days and pushed the other services into swap. Alertmanager is capped at 128 MB                                                                                                                                                                                                                                                                               |
| Alerts         | Optional `ALERT_WEBHOOK_URL` in `demo.env` (a Slack or Teams incoming webhook) receives device alerts from telemetry-api and service alerts from Alertmanager; device alerts link to the site's Alerts page                                                                                                                                                                                                                                               |
| Cost           | About $55 a month running, about $1.80 a day, plus a few dollars a month for the HSM key; covered by the $300 trial credit                                                                                                                                                                                                                                                                                                                                |

### Request routing (Caddy)

| Path                                                          | Service                                 |
| ------------------------------------------------------------- | --------------------------------------- |
| /api/v1/firmware\*, /api/v1/campaigns\*, /api/v1/audit-logs\* | firmware-api:3001                       |
| /api/v1/telemetry\*                                           | telemetry-api:3002                      |
| /api/v1/\*                                                    | device-api:8080 (actuator not routed)   |
| s3.\<site\>                                                   | MinIO, for presigned firmware downloads |
| everything else                                               | admin portal                            |

### Scripts

1. `deploy/gcp/deploy.sh` (laptop): checks gcloud is installed, enables the Compute API, reserves the IP, adds the firewall rule, creates or starts the VM, copies the code, runs setup.
2. `deploy/gcp/device-ca-kms.sh` (laptop, run by deploy.sh): enables Cloud KMS, creates the service account and key ring, then the key. If the server still has a CA key file from before, the key is imported (wrapped on the server with the import job's RSA-3072 key, so only KMS can open it) and existing device certificates stay valid; otherwise KMS generates the key. Grants the service account `cloudkms.signerVerifier` on the key and switches the server to it (a restart of about 2 minutes, once).
3. `deploy/gcp/setup.sh` (server): installs Docker, creates secrets once, saves `DEVICE_CA_KMS_KEY` in them, builds the five images one at a time, starts everything, waits for HTTPS, deletes the CA key file once device-api has started with the KMS key, prints the address and admin password.
4. `deploy/gcp/tunnel.sh` (laptop): SSH tunnel to Grafana, Prometheus, Alertmanager (local port 19093), Jaeger and the simulator control page.

A redeploy copies only the code and rebuilds what changed, about 5 minutes; the first deploy takes about 25 minutes.

## Testing

| Level       | What                                                                                                                | Run with                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Unit        | Jest for the Node services, libraries, simulator and portal; JUnit with H2 for device-api                           | `pnpm test`, `pnpm test:device-api`       |
| Integration | device-api controllers, security and persistence across a restart (Spring Boot test context, H2 in PostgreSQL mode) | `pnpm test:device-api`                    |
| End-to-end  | The whole platform in Docker with five simulated devices, driven through the public APIs (`tools/e2e`)              | `pnpm e2e`; CI job `e2e` after `validate` |

The end-to-end suite starts `tools/e2e/compose.yaml` as Compose project `dmp-e2e` (its own ports 18080, 13001, 13002, 13010 and 18883 on localhost, test-only secrets, no volumes kept), so it can run beside the local stack. It checks, in order: sign-in, a wrong password and missing tokens are refused, a viewer cannot upload; the simulated devices register, get certificates and come online over mutual TLS; two firmware versions are uploaded, signed, approved and verified; a campaign to the version the simulator always fails pauses at a 50% error rate and rolls every failed device back to 1.0.0; a battery fault opens an alert, an operator acknowledges it and it closes when the readings recover; and the audit trail holds device-api's sign-ins, registrations and certificates beside the release and the automatic pause. A second spec enrols two devices of its own, connects them to the broker with their certificates, revokes one, and checks that it is disconnected within seconds, cannot reconnect, and that the other stays connected throughout. On failure, `tools/e2e/run.sh` saves every container's log in `dist/e2e-logs` (uploaded as a CI artifact). `E2E_KEEP=1` leaves the stack running.

## Areas of improvement

Every HTTP API requires a sign-in token and a permission, devices connect to the broker with their own certificate, and the services keep no state that only one copy can hold. Device CA keys are held in an HSM, and revoking a device disconnects only that device. The largest remaining gap is the single-server deployment (no backups or failover).

| Priority   | Area               | Gap                                                                                                                                          | Recommended change                                                                                                           |
| ---------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| P2 - later | Cloud architecture | One VM with self-hosted Postgres, Kafka and MinIO; no backups or failover                                                                    | Cloud SQL, Cloud Storage, Secret Manager, a KMS key for firmware signing, and Cloud Run or GKE                               |
| P2 - later | Multiple copies    | The services can now run as several copies, but the deployment runs one of each, behind no load balancer                                     | Run two or more copies of each service on Cloud Run or GKE once the data stores are managed                                  |
| P2 - later | Signing identity   | Every container on the server can get the service account's token from the metadata server, so any of them could sign with the device CA key | Run device-api with its own identity (Cloud Run or GKE Workload Identity), or block the metadata server for other containers |
| P2 - later | Single sign-on     | Users and passwords are managed in device-api; there is no single sign-on or multi-factor sign-in                                            | Connect an identity provider (OIDC) and map its groups to roles                                                              |
| P2 - later | Portal tests       | The firmware and create-campaign pages have no unit tests, and the end-to-end suite drives the APIs, not the browser                         | Add component tests for those pages and a few browser tests (Playwright) for sign-in and a release                           |
| P2 - later | Live updates       | The portal polls every 2 to 5 seconds per open page                                                                                          | Push updates with server-sent events or WebSockets                                                                           |
| P2 - later | Demo hardening     | SSH is open to the internet; the site uses an sslip.io name; Swagger UI is on                                                                | Limit SSH to known addresses, use a company domain, turn Swagger off in production                                           |
| P2 - later | Codebase           | `notification-service`, `ota-update-service` and `web-admin` are unused stubs or an older UI; EMQX runs but is unused                        | Remove them or mark them as experimental                                                                                     |
| P2 - later | Data               | Telemetry keeps 30 days of raw rows in Postgres with no downsampling                                                                         | Use a time-series store or TimescaleDB with rollups for long-term trends                                                     |

## Keeping this document current

- Update this file in the same commit or pull request as the change it describes: new or changed endpoints, permissions, tables, MQTT or Kafka topics, environment variables, thresholds, pages, deployment steps or scripts.
- When an improvement item is done, remove its row (or move it to the relevant section as current behaviour). When you find a new gap, add a row with a priority.
- Change the "Last updated" date at the top.
- The pull request template has a checkbox for this.
