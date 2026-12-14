# Device Management Platform — Design Overview and Low-Level Design

Last updated: 2026-12-14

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

The code lives in one Nx monorepo (pnpm, Node 22) with a separate Maven project for device-api. It is demo-ready, not production-ready: the main gaps are high availability, managed data stores, real device identity, and test coverage of the UI. The last section ranks them.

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

| Layer         | Technology                                                                    | Version                  |
| ------------- | ----------------------------------------------------------------------------- | ------------------------ |
| Web app       | Angular, TypeScript                                                           | 21                       |
| Node services | NestJS on Node.js                                                             | Node 22                  |
| Java service  | Spring Boot, Flyway, Spring Security                                          | Spring Boot 3.5, Java 17 |
| Workspace     | Nx monorepo, pnpm                                                             | pnpm 9.15                |
| Messaging     | Mosquitto (MQTT), Kafka                                                       |                          |
| Storage       | Postgres, MinIO                                                               |                          |
| Edge          | Caddy                                                                         | 2.8                      |
| Observability | Prometheus, Grafana, Loki, Promtail, Jaeger                                   |                          |
| CI            | GitHub Actions: lint, unit tests, affected builds, Maven tests, security scan |                          |

## Device registry and access control (device-api)

device-api is the system of record for devices and users: it registers devices, records heartbeats, marks silent devices offline, and issues the JWTs every other service trusts. It is a Spring Boot service on port 8080, backed by Postgres with Flyway migrations.

### Components

| Component                                             | Responsibility                                                                                                          |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| DeviceController, DeviceServiceImpl                   | Register, list, filter, export and profile devices; ingest heartbeats                                                   |
| DeviceCertificateAuthority                            | The device CA (EC P-256, 10 years): issues device certificates, the broker's server certificate and the revocation list |
| DeviceCertificateService, DeviceCertificateController | Issue, reissue and revoke a device's certificate; publish the revocation list                                           |
| DeviceTokenVerifier, DeviceTokenAuthenticationFilter  | Checks device-signed tokens (`Authorization: Device <jwt>`) against the device's current certificate                    |
| DeviceHeartbeatScheduler                              | Runs every heartbeat timeout (default 5 min) and marks devices with no recent heartbeat offline                         |
| AuthController, JwtTokenService                       | Login, refresh, logout, current user; HMAC-signed access tokens (15 min)                                                |
| RefreshTokenStore                                     | Refresh tokens (7 days), stored as hashes and rotated on every refresh                                                  |
| UserAuthenticationService                             | Users seeded from configuration, passwords hashed with BCrypt and checked against the password policy                   |
| RoleManagementService, AccessManagementController     | Roles, permissions and user role assignments, stored in the database                                                    |
| CorrelationIdFilter                                   | Adds `X-Correlation-ID` to every request and log line                                                                   |
| SecurityConfig                                        | JWT resource server, role checks, CORS (allowed origins set by `app.cors.allowed-origins`)                              |

### API

| Method and path                                                       | Permission                         | Purpose                                                                                 |
| --------------------------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------- |
| POST /api/v1/auth/login, /refresh, /logout                            | none                               | Sign in, renew, sign out                                                                |
| GET /api/v1/auth/me                                                   | signed in                          | Current user and permissions                                                            |
| POST /api/v1/devices                                                  | DEVICE_WRITE                       | Register a device; with `publicKeyPem`, also issue its certificate                      |
| POST /api/v1/devices/{serial}/heartbeat                               | DEVICE_WRITE, or the device itself | Record a heartbeat; sets firmware version and last-seen time                            |
| POST /api/v1/devices/{serial}/certificate                             | DEVICE_WRITE                       | Issue a certificate for the device's public key; replaces (and revokes) the current one |
| DELETE /api/v1/devices/{serial}/certificate                           | DEVICE_WRITE                       | Revoke the device's certificate; the broker disconnects it                              |
| GET /api/v1/devices/ca                                                | none                               | The device CA certificate (PEM), for devices to trust the broker                        |
| GET /api/v1/devices, /export, /{serial}, /{serial}/profile            | DEVICE_READ                        | Inventory, CSV export, detail, profile                                                  |
| GET /api/v1/users                                                     | USER_READ                          | Users and their roles                                                                   |
| GET, POST, PUT /api/v1/roles, PUT /users/{id}/roles, GET /permissions | ROLE_MANAGE                        | Role management                                                                         |

### Data model

- **devices**: serial number (unique, 6 to 64 characters, `^[A-Z0-9][A-Z0-9-]*$`), model, firmware version, customer, location, status, registration, onboarding and connectivity status, last-seen time, and its current certificate (ID = hex serial, subject, validity, status, PEM).
- **device_certificate_revocations**: every revoked certificate (ID, device serial, revoked time, reason: revoked or superseded); the source of the revocation list.
- **roles**, **role_permissions**, **user_role_assignments**: four system roles (SUPER_ADMIN, ADMIN, OPERATOR, VIEWER) over thirteen permissions. device-api enforces DEVICE_READ, DEVICE_WRITE, USER_READ, USER_WRITE and ROLE_MANAGE; firmware-api and telemetry-api enforce AUDIT_READ, FIRMWARE_READ, FIRMWARE_WRITE, CAMPAIGN_READ, CAMPAIGN_WRITE, RELEASE_APPROVE, SIGNING_KEY_MANAGE and TELEMETRY_READ. System roles are re-applied at every startup, so new permissions reach existing databases without a migration.

| Role        | Permissions                                                                                                                                        |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Super Admin | All                                                                                                                                                |
| Admin       | All except ROLE_MANAGE                                                                                                                             |
| Operator    | DEVICE_READ, DEVICE_WRITE, FIRMWARE_READ, FIRMWARE_WRITE, CAMPAIGN_READ, CAMPAIGN_WRITE, TELEMETRY_READ: runs releases, but an Admin approves them |
| Viewer      | DEVICE_READ, FIRMWARE_READ, CAMPAIGN_READ, TELEMETRY_READ                                                                                          |

### Key flows

1. **Sign-in**: the email and password are checked against the BCrypt hash; the service returns a 15-minute access token and a 7-day refresh token. The portal refreshes before expiry.
2. **Heartbeat**: a device posts its firmware version with a token it signed itself; device-api updates `last_seen_at` and sets the device online.
3. **Offline detection**: the scheduler marks every device whose last heartbeat is older than the timeout as offline.

### Design notes

- Users are defined in configuration, not the database; only their role assignments are stored. Passwords come from environment variables, and the cloud deployment generates them.
- Refresh tokens live in memory, so a restart signs everyone out.
- A device's identity is its own key pair, which never leaves the device. device-api signs its public key into a certificate (CN = serial, client-auth only, 365 days). Registering without a key leaves the device without a certificate, so it cannot reach the broker.
- Device tokens are ES256 (or RS256) JWTs signed with the device key: subject = serial, audience `device-api`, lifetime at most 10 minutes (`DEVICE_TOKEN_MAX_LIFETIME`). They are accepted only for the device's own heartbeat and only while its certificate is valid.
- The CA private key is in `DEVICE_CA_KEY_DIR` (mode 0600). device-api writes `ca.crt`, `crl.pem`, `broker.crt` and `broker.key` to `DEVICE_CA_PUBLISH_DIR` for the broker; the broker certificate names `DEVICE_CA_BROKER_HOSTNAMES` and is renewed 30 days before expiry. The revocation list is valid for 7 days (`DEVICE_CA_CRL_VALIDITY`) and is rewritten when a certificate is revoked or the list is past half its validity, checked at startup and daily (`DEVICE_CA_CRL_REFRESH_CRON`).

### MQTT broker access

| Listener | Who                 | How they sign in                                                 | Allowed topics                                                                                                                                               |
| -------- | ------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1883     | Services (internal) | User name and password; no anonymous access                      | firmware-api: send `devices/+/ota/update`, `ota/dead-letter/#`, read acks; telemetry-api: read heartbeat and telemetry; exporter: `$SYS/#`                   |
| 8883     | Devices             | TLS 1.2+ with a client certificate from the device CA; user = CN | Its own topics only: read `devices/{serial}/ota/update`; send `devices/{serial}/telemetry`, `devices/{serial}/heartbeat`, `campaigns/+/devices/{serial}/ack` |

The broker (`infra/mosquitto`) builds its password file from `MQTT_*_PASSWORD` at startup and waits for device-api to publish the CA files. Revoking a certificate stops new connections at once; to cut off a device that is already connected, the broker's entrypoint watches `crl.pem` and restarts the broker when it changes, so every device reconnects within a few seconds.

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

Every change to firmware, campaigns and signing keys is recorded once in `audit_events`, a table that a database trigger keeps append-only (updates and deletes are refused). Deleting a campaign or firmware build therefore keeps its history, and the deletion itself is recorded.

| Field                                     | Content                                                                                                                                                                                                                                                     |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| occurred_at                               | Server time of the action                                                                                                                                                                                                                                   |
| actor, actor_name                         | Email and name of the signed-in user; `system` for work the service does on its own (scheduler, device acknowledgements, rollout steps)                                                                                                                     |
| ip_address                                | Client address (Caddy's `X-Forwarded-For`)                                                                                                                                                                                                                  |
| source, action                            | `firmware` (UPLOAD, SIGN, APPROVE, DOWNLOAD, DELETE), `campaign` (CREATED, APPROVED, STARTED, STAGE*STARTED, STAGE_COMPLETED, PAUSED, RESUMED, CANCELLED, COMPLETED, DELETED, DEVICE_RETRIED, ROLLBACK*\*), `signing-key` (KEY_ROTATED), `audit` (EXPORTED) |
| resource_type, resource_id, resource_name | The firmware build ("model version"), campaign name or key ID at the time                                                                                                                                                                                   |
| details                                   | The action's parameters as JSON                                                                                                                                                                                                                             |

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

A campaign that needs approval starts in Pending approval; otherwise it starts Scheduled. A 30-second scheduler starts campaigns whose start time has passed.

### Data model

| Entity          | Key fields                                                                                                                                                                                                                         |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Campaign        | firmware, target models, target rules, stages, status, retry settings, metadata (`pauseOnErrorRate`, `autoRollback`, pause reason, `autoPause` trigger, `autoRollbackError`)                                                       |
| Stage           | name, device percentage, pause condition (none, error rate, success rate, duration, manual), wait time                                                                                                                             |
| Campaign device | device, stage, status (pending, scheduled, in progress, success, failed, retrying, excluded, permanently failed), previous version, failure reason                                                                                 |
| Audit entry     | CREATED, APPROVED, STARTED, PAUSED, RESUMED, STAGE_COMPLETED, COMPLETED, CANCELLED, DELETED, ROLLBACK_STARTED, ROLLBACK_COMPLETED, ROLLBACK_FAILED, and more, with the signed-in user and details; also written to the audit trail |

Tables: `ota_campaigns`, `ota_campaign_devices`, `ota_campaign_audit`. The engine works on an in-memory copy and writes each change through to Postgres.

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

| Channel                                           | Direction  | Detail                                                                                                                    |
| ------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------- |
| MQTT `devices/+/heartbeat`, `devices/+/telemetry` | In         | QoS 1; device ID taken from the topic                                                                                     |
| POST /api/v1/telemetry                            | In         | Same event shape over HTTP, for tools and tests; needs DEVICE_WRITE                                                       |
| Kafka `device.telemetry`                          | In and out | Publishes each ingested event with header `source: telemetry-api`; consumes events from other producers and skips its own |
| Postgres `device_telemetry`                       | Store      | One row per event, indexed by device and time; rows older than 30 days deleted hourly                                     |
| GET /api/v1/telemetry/summary                     | Out        | Fleet summary for the dashboard; needs TELEMETRY_READ                                                                     |
| GET /api/v1/telemetry/devices/{id}                | Out        | One device's history; needs TELEMETRY_READ                                                                                |

### Fleet summary logic

- **Online**: a device is online if its last heartbeat arrived within 90 seconds (`TELEMETRY_ONLINE_WINDOW_SECONDS`), measured on the server clock.
- **Firmware distribution**: count of devices per latest reported version.
- **Latest state**: the last known value of each metric per device, so a heartbeat without battery data does not erase the last battery reading.
- **Recent telemetry**: the newest 50 events, kept in a list that is updated as each reading arrives, so a summary request does no sorting and stays fast however much history is held.

### Alert rules

| Condition               | Severity |
| ----------------------- | -------- |
| Battery below 20%       | Critical |
| Battery below 30%       | Warning  |
| Temperature above 75 °C | Critical |
| CPU above 90%           | Warning  |
| Memory above 90%        | Warning  |

Alerts are computed on every summary request from the latest state; they are not stored, acknowledged or sent anywhere.

### Design notes

- Each device keeps its last 1,000 readings in memory (`TELEMETRY_MEMORY_RECORDS`) for the history endpoint; the full 30 days is in Postgres. An earlier version kept 50,000 per device and sorted all of them on every summary request, which made the dashboard take over a second to load after a few days.
- HTTP access uses the same AccessControlModule as firmware-api (libs/auth): every route except `/health` needs a device-api token, so telemetry-api also needs `JWT_SECRET`.
- Latest state and heartbeat times are held in memory, so the online count starts from zero after a restart until devices report again.
- An earlier version consumed its own Kafka messages in a loop; the source header now prevents that.

## Admin portal

The admin portal is the single screen for operators: sign in, watch the fleet, manage firmware and run campaigns. It is an Angular 21 app (standalone components, zoneless change detection) served by nginx in production and calling the APIs on its own address under `/api/v1`.

### Pages

| Route                       | Page                                                                                                                 | Access         | Data source             |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------- | ----------------------- |
| /login                      | Sign-in                                                                                                              | Public         | device-api auth         |
| /dashboard                  | Online count, firmware distribution, alerts, recent telemetry; refreshes every 5 s                                   | Signed in      | telemetry-api summary   |
| /devices, /devices/{serial} | Inventory with filters and export; device profile                                                                    | DEVICE_READ    | device-api              |
| /firmware                   | Upload, approve, verify, download, rotate signing key                                                                | FIRMWARE_READ  | firmware-api            |
| /ota-updates, /{id}         | Campaign list and live detail with stages, devices and activity; refreshes every 2 s                                 | CAMPAIGN_READ  | firmware-api campaigns  |
| /ota-updates/new            | Create form                                                                                                          | CAMPAIGN_WRITE | firmware-api campaigns  |
| /users                      | Users and role assignment                                                                                            | ROLE_MANAGE    | device-api              |
| /audit-logs                 | Audit trail with date, area, action, user and text filters; expandable details (address, entry ID, JSON); CSV export | AUDIT_READ     | firmware-api audit-logs |
| /settings                   | Account (roles, permissions) and environment (name, build, API path)                                                 | Signed in      | device-api auth         |

### Core services

- **AuthService**: signs in, stores the session in local storage, refreshes the access token before it expires, signs out.
- **Auth interceptor**: adds `Authorization: Bearer <token>` to API calls.
- **Error interceptor**: signs the user out on a 401 from any API other than the auth endpoints, and shows notifications for other errors. Background polling calls pass `silent: true` (the `SILENT_ERRORS` request context), so a failed poll shows no pop-up; the page shows its own connection state instead.
- **Auth guard**: sends signed-out users to /login and checks a route's permission.
- **Actions by permission**: pages hide what the user cannot do: upload (FIRMWARE_WRITE), approve a build or campaign (RELEASE_APPROVE), rotate the signing key (SIGNING_KEY_MANAGE), and create or control campaigns (CAMPAIGN_WRITE). The APIs enforce the same rules.
- **ApiService**: one wrapper over HttpClient with the base URL from the environment.
- **Shared UI** (`shared/ui`): page header with breadcrumbs, KPI card, status badge, state panel (empty, error, info), confirm dialog, relative-time pipe.
- **Navigation**: the sidebar is grouped into Fleet, Software and Administration (`nav.config.ts`); the top bar shows the environment name (Local or Demo) from the environment file.

### Design notes

- Live pages poll instead of using push updates; this is simple but puts a steady load on the APIs, about one summary request every 5 seconds per open dashboard.
- 16 unit test files cover the core services, routes, shared UI, the dashboard, devices and campaign pages; the firmware, users and create-campaign pages have no tests.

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

The stack covers metrics, logs and traces, but only device-api is fully wired: the two Node.js services export no metrics or traces yet. Configuration lives in `infra/observability`.

| Tool               | What it collects                            | Sources today                                                             |
| ------------------ | ------------------------------------------- | ------------------------------------------------------------------------- |
| Prometheus         | Metrics, scraped every 15 s                 | device-api (Spring Actuator), Kafka exporter, MQTT broker exporter        |
| Grafana            | Dashboards over Prometheus, Loki and Jaeger | Two dashboards: Device API Service Health, OTA Campaign Health            |
| Loki with Promtail | Container logs, searchable with LogQL       | All containers; device-api logs are JSON with trace ID and correlation ID |
| Jaeger             | Distributed traces                          | device-api (OpenTelemetry)                                                |

### Dashboards

- **Device API Service Health**: JVM heap, CPU, HTTP request rate, HTTP error rate and p95 latency. The p95 latency panel is empty because device-api does not publish latency histograms.
- **OTA Campaign Health**: MQTT messages received per minute, subscriptions and connections. Kafka metrics are scraped but not yet on a dashboard.

### Access

Locally the tools run on ports 3000, 9090, 3100 and 16686. In the cloud deployment they are bound to the server's loopback address and reached through `deploy/gcp/tunnel.sh` (SSH tunnel), so none is exposed to the internet.

### Example queries

- Heartbeats arriving: `{service="device-api"} |= "Heartbeat received"` in Loki.
- Error rate: `sum(rate(http_server_requests_seconds_count{status=~"5.."}[5m]))` in Prometheus.

## Deployment (local and Google Cloud)

The platform runs on a developer laptop for development and on one Google Cloud server for demos, where all 18 parts run as containers under Docker Compose.

### Local

- Infrastructure (Postgres, Redis, Kafka, Mosquitto, MinIO, the observability tools) runs in Docker Compose.
- The apps run from source with Nx (`pnpm start:firmware-api`, `start:telemetry-api`, `start` for the portal) and Maven for device-api; settings come from `.env.local` files that git ignores.

### Google Cloud demo

| Item           | Choice                                                                                                                                                                                                                        |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server         | One e2-standard-2 VM (2 vCPU, 8 GB), Ubuntu 24.04, 30 GB disk, 4 GB swap, us-central1-a                                                                                                                                       |
| Address        | Static IP; site name `<ip-with-dashes>.sslip.io`                                                                                                                                                                              |
| HTTPS          | Caddy reverse proxy with automatic Let's Encrypt certificates                                                                                                                                                                 |
| Open ports     | 80 and 443; SSH (22) from the project's default firewall rule                                                                                                                                                                 |
| Secrets        | Generated on first run into `/opt/dmp-demo/demo.env` (mode 600): JWT secret (shared by device-api, firmware-api and telemetry-api), user passwords, MinIO keys, MQTT service passwords (added to an existing file if missing) |
| Device CA      | Docker volume `device_ca` (CA key, device-api only); `device_ca_public` (certificate, revocation list, broker key) mounted read-only into the broker                                                                          |
| Browser origin | device-api allows the site address through `APP_CORS_ALLOWED_ORIGINS`                                                                                                                                                         |
| Signing keys   | Docker volume `firmware_keys`                                                                                                                                                                                                 |
| Simulator      | Signs in as the operator; device keys and certificates in volume `simulator_credentials`; connects to `mqtts://mqtt:8883`                                                                                                     |
| Memory limits  | Jaeger keeps at most 20,000 traces, capped at 768 MB; without it, Jaeger grew to 5.6 GB in 3 days and pushed the other services into swap                                                                                     |
| Cost           | About $55 a month running, about $1.80 a day; covered by the $300 trial credit                                                                                                                                                |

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
2. `deploy/gcp/setup.sh` (server): installs Docker, creates secrets once, builds the five images one at a time, starts everything, waits for HTTPS, prints the address and admin password.
3. `deploy/gcp/tunnel.sh` (laptop): SSH tunnel to Grafana, Prometheus, Jaeger and the simulator control page.

A redeploy copies only the code and rebuilds what changed, about 5 minutes; the first deploy takes about 25 minutes.

## Areas of improvement

Every HTTP API requires a sign-in token and a permission, and devices connect to the broker with their own certificate. The largest remaining gaps are scale (one copy of each service) and operations (metrics, alerting, backups).

| Priority   | Area               | Gap                                                                                                                                   | Recommended change                                                                                                   |
| ---------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| P1 - next  | Scalability        | Refresh tokens, telemetry state and the campaign engine live in one process's memory, so no service can run more than one copy        | Move shared state to Redis or Postgres; run the campaign scheduler with a lock or a single leader                    |
| P1 - next  | Observability      | firmware-api and telemetry-api export no metrics or traces; the p95 latency panel is empty; Kafka has no dashboard                    | Add OpenTelemetry to the Node services, enable latency histograms, add an OTA and Kafka dashboard                    |
| P1 - next  | Alerting           | Health alerts are computed on each request; nothing is stored, acknowledged or sent                                                   | Store alert state, add acknowledge and resolve, notify by email or chat; add Prometheus alert rules for the services |
| P1 - next  | Access control     | Users are defined in configuration; there is no way to add a user or reset a password                                                 | Store users in the database with an admin screen, or connect single sign-on                                          |
| P1 - next  | Audit coverage     | The audit trail covers firmware, campaigns and signing keys, but not sign-ins, user role changes or device registration in device-api | Have device-api write its events to the same trail (shared table or an audit topic), including failed sign-ins       |
| P1 - next  | Code quality       | `ota-update-create-page` fails 16 lint rules (old `*ngIf`/`*ngFor` templates, constructor injection), so the portal lint step fails   | Move it to built-in control flow and `inject()`                                                                      |
| P1 - next  | Testing            | Portal pages have few tests and there is no end-to-end test in CI                                                                     | Add end-to-end tests for sign-in, firmware upload and a campaign with rollback, using the simulator                  |
| P1 - next  | Device identity    | Revoking a certificate restarts the broker, briefly disconnecting every device; the CA key is a file on the server                    | Use a broker that can drop one session (EMQX, or a Mosquitto plugin); keep the CA key in a KMS or HSM                |
| P2 - later | Cloud architecture | One VM with self-hosted Postgres, Kafka and MinIO; no backups or failover                                                             | Cloud SQL, Cloud Storage, Secret Manager, a KMS key for firmware signing, and Cloud Run or GKE                       |
| P2 - later | Live updates       | The portal polls every 2 to 5 seconds per open page                                                                                   | Push updates with server-sent events or WebSockets                                                                   |
| P2 - later | Demo hardening     | SSH is open to the internet; the site uses an sslip.io name; Swagger UI is on                                                         | Limit SSH to known addresses, use a company domain, turn Swagger off in production                                   |
| P2 - later | Codebase           | `notification-service`, `ota-update-service` and `web-admin` are unused stubs or an older UI; EMQX runs but is unused                 | Remove them or mark them as experimental                                                                             |
| P2 - later | Data               | Telemetry keeps 30 days of raw rows in Postgres with no downsampling                                                                  | Use a time-series store or TimescaleDB with rollups for long-term trends                                             |

## Keeping this document current

- Update this file in the same commit or pull request as the change it describes: new or changed endpoints, permissions, tables, MQTT or Kafka topics, environment variables, thresholds, pages, deployment steps or scripts.
- When an improvement item is done, remove its row (or move it to the relevant section as current behaviour). When you find a new gap, add a row with a priority.
- Change the "Last updated" date at the top.
- The pull request template has a checkbox for this.
