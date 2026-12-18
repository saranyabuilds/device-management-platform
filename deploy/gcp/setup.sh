#!/usr/bin/env bash
# Sets up and starts the whole platform on an Ubuntu server. deploy.sh runs it on the GCP server
# after copying the code; you can also run it there by hand.
#
# Safe to run again: secrets, data and firmware signing keys from earlier runs are kept.
#
# Options (environment variables):
#   DOMAIN=demo.example.com   use your own domain (its DNS must point at this server);
#                             default <server-ip>.sslip.io, which needs no DNS setup
#   DEVICE_CA_KMS_KEY=...     the Cloud KMS key version holding the device CA key (set by
#                             deploy.sh through device-ca-kms.sh); saved in the secrets file
#
# Settings left by managed-data.sh in /opt/dmp-demo/incoming.env (Cloud SQL, Cloud Storage,
# Secret Manager, the firmware signing key) are merged into the secrets file, and the data is
# moved to those services once: the local database and MinIO volumes are kept for a rollback.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATE_DIR=/opt/dmp-demo
ENV_FILE="$STATE_DIR/demo.env"
INCOMING="$STATE_DIR/incoming.env"
COMPOSE=(sudo docker compose -f "$REPO_DIR/deploy/gcp/compose.yaml" --env-file "$ENV_FILE")
PG_IMAGE=postgres:16-alpine
AWS_CLI_IMAGE=amazon/aws-cli:2.22.35
# Built one at a time so a small server does not run out of memory.
BUILD_ORDER=(device-api admin-portal firmware-api telemetry-api device-simulator)

log() { printf '\n==> %s\n' "$*"; }

# Hex text of the given length (no pipe, so it cannot fail on SIGPIPE under pipefail).
random_text() { openssl rand -hex "$(($1 / 2))"; }

# Secrets added after the first deploy: appended to an existing secrets file when missing.
add_missing_secrets() {
  local name added=0
  for name in MQTT_FIRMWARE_API_PASSWORD MQTT_TELEMETRY_API_PASSWORD MQTT_EXPORTER_PASSWORD \
    MQTT_HEALTHCHECK_PASSWORD; do
    if ! sudo grep -q "^$name=" "$ENV_FILE"; then
      echo "$name=$(random_text 32)" | sudo tee -a "$ENV_FILE" >/dev/null
      added=1
    fi
  done
  if [[ $added == 1 ]]; then log "Added new secrets to $ENV_FILE"; fi
}

install_docker() {
  if command -v docker >/dev/null 2>&1 && sudo docker compose version >/dev/null 2>&1; then
    return
  fi
  log "Installing Docker"
  curl -fsSL https://get.docker.com | sudo sh
  sudo systemctl enable --now docker
}

add_swap() {
  # Building the images briefly needs more memory than running them.
  if [[ -n "$(swapon --show --noheadings)" ]]; then return; fi
  log "Adding 4 GB of swap"
  sudo fallocate -l 4G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
}

site_host() {
  if [[ -n "${DOMAIN:-}" ]]; then
    echo "$DOMAIN"
    return
  fi
  local ip
  ip=$(curl -fsS -H 'Metadata-Flavor: Google' \
    http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip)
  # sslip.io resolves 34-56-78-90.sslip.io to 34.56.78.90, so HTTPS works without a domain.
  echo "${ip//./-}.sslip.io"
}

create_secrets() {
  if sudo test -f "$ENV_FILE"; then
    log "Keeping the existing secrets in $ENV_FILE"
    return
  fi
  log "Creating secrets in $ENV_FILE"
  local host
  host=$(site_host)
  sudo install -d -m 700 "$STATE_DIR"
  # Account passwords must meet device-api's policy: 12+ characters with an uppercase letter,
  # a lowercase letter, a digit and a symbol ("-" counts).
  sudo tee "$ENV_FILE" >/dev/null <<EOF
# Secrets for the demo platform. Created by setup.sh; keep this file private.
SITE_HOST=$host
S3_ENDPOINT=https://s3.$host
POSTGRES_PASSWORD=$(random_text 32)
JWT_SECRET=$(random_text 64)
MINIO_ROOT_USER=firmware
MINIO_ROOT_PASSWORD=$(random_text 32)
MINIO_KMS_SECRET_KEY=firmware-key:$(openssl rand -base64 32)
ADMIN_USER_PASSWORD=Admin-$(random_text 16)-7
OPERATOR_USER_PASSWORD=Oper-$(random_text 16)-7
VIEWER_USER_PASSWORD=View-$(random_text 16)-7

# Virtual devices
SIM_COUNT=10
SIM_MODEL=SENSOR-HUB-X1
SIM_FIRMWARE_VERSION=1.0.0
SIM_FAIL_VERSIONS=2.2.0
EOF
  sudo chmod 600 "$ENV_FILE"
}

setting() { sudo grep -E "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2- || true; }

# Sets NAME=VALUE in the secrets file, replacing an earlier value.
# The value goes in on stdin (never on a command line, any characters allowed); the file is
# replaced atomically and stays readable by root only.
save_setting() {
  printf '%s' "$2" | sudo python3 -c '
import os, sys
name, path = sys.argv[1], sys.argv[2]
value = sys.stdin.read()
lines = open(path).read().splitlines() if os.path.exists(path) else []
line = f"{name}={value}"
found = False
for i, current in enumerate(lines):
    if current.startswith(name + "="):
        lines[i], found = line, True
        break
if not found:
    lines.append(line)
temp = path + ".new"
fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    f.write("\n".join(lines) + "\n")
os.replace(temp, path)
' "$1" "$ENV_FILE"
}

save_ca_key_setting() {
  if [[ -n "${DEVICE_CA_KMS_KEY:-}" && "$(setting DEVICE_CA_KMS_KEY)" != "$DEVICE_CA_KMS_KEY" ]]; then
    log "Device CA key: Cloud KMS ($DEVICE_CA_KMS_KEY)"
    save_setting DEVICE_CA_KMS_KEY "$DEVICE_CA_KMS_KEY"
  fi
}

# Once device-api runs with the KMS key, the CA key file is no longer used: delete it, so the key
# exists only in KMS. device-api starts only if the KMS key is the CA's key and signs correctly.
retire_ca_key_file() {
  local key_file=/var/lib/docker/volumes/dmp-demo_device_ca/_data/ca.key
  if [[ -z "$(setting DEVICE_CA_KMS_KEY)" ]] || ! sudo test -f "$key_file"; then
    return
  fi
  local logs
  logs=$("${COMPOSE[@]}" logs device-api 2>/dev/null || true)
  if ! grep -q "Loaded device CA .*(Cloud KMS key" <<<"$logs"; then
    echo "device-api has not loaded the CA from Cloud KMS yet; keeping $key_file" >&2
    return
  fi
  log "device-api signs with the KMS key; deleting the CA key file from the server"
  sudo shred -u "$key_file"
}

# Only device-api and firmware-api may reach the metadata server (see metadata-guard.sh).
install_metadata_guard() {
  log "Limiting the metadata server to device-api and firmware-api"
  sudo install -m 755 "$REPO_DIR/deploy/gcp/metadata-guard.sh" /usr/local/sbin/dmp-metadata-guard
  sudo install -m 644 "$REPO_DIR/deploy/gcp/dmp-metadata-guard.service" \
    /etc/systemd/system/dmp-metadata-guard.service
  sudo systemctl daemon-reload
  sudo systemctl enable dmp-metadata-guard.service >/dev/null 2>&1
  sudo systemctl restart dmp-metadata-guard.service
}

# The containers' network now has a fixed address range. A network created before that is
# removed with its containers (volumes, and so all data, are kept) and created again.
recreate_old_network() {
  local subnet
  subnet=$(sudo docker network inspect dmp-demo_default \
    --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}' 2>/dev/null || true)
  if [[ -n "$subnet" && "$subnet" != 172.30.0.0/24 ]]; then
    log "Moving the containers to the fixed address range (a short outage; data is kept)"
    "${COMPOSE[@]}" down --remove-orphans
  fi
}

# --- Secret Manager ------------------------------------------------------------------------
# The server's service account may read the secret and add versions to it. Tokens come from the
# metadata server, which processes on the server itself may reach.
access_token() {
  curl -fsS -H 'Metadata-Flavor: Google' \
    http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token |
    python3 -c 'import json, sys; print(json.load(sys.stdin)["access_token"])'
}

# The latest version of the secret on stdout; nothing when it has none.
read_secret() {
  local token
  token=$(access_token)
  curl -fsS -H @<(printf 'Authorization: Bearer %s' "$token") \
    "https://secretmanager.googleapis.com/v1/$1/versions/latest:access" 2>/dev/null |
    python3 -c 'import base64, json, sys; sys.stdout.write(base64.b64decode(json.load(sys.stdin)["payload"]["data"]).decode())' 2>/dev/null ||
    true
}

incoming_setting() { sudo grep -E "^$1=" "$INCOMING" 2>/dev/null | tail -1 | cut -d= -f2- || true; }

# A new server (or a lost disk) gets the secrets back from Secret Manager.
restore_secrets() {
  local secret
  secret=$(incoming_setting ENV_SECRET)
  if sudo test -f "$ENV_FILE" || [[ -z "$secret" ]]; then return; fi
  local saved
  saved=$(read_secret "$secret")
  if [[ -n "$saved" ]]; then
    log "Restoring the secrets file from Secret Manager ($secret)"
    sudo install -d -m 700 "$STATE_DIR"
    printf '%s\n' "$saved" | sudo sh -c "umask 077; cat > '$ENV_FILE'"
  fi
}

# Settings from managed-data.sh replace earlier values.
merge_incoming() {
  if ! sudo test -f "$INCOMING"; then return; fi
  log "Saving the managed services' settings in $ENV_FILE"
  local line
  while IFS= read -r line; do
    [[ "$line" == *=* ]] && save_setting "${line%%=*}" "${line#*=}"
  done < <(sudo cat "$INCOMING")
  sudo shred -u "$INCOMING"
}

# The secrets file is kept in Secret Manager too: a new version whenever it changes.
backup_secrets() {
  local secret
  secret=$(setting ENV_SECRET)
  if [[ -z "$secret" ]]; then return; fi
  if [[ "$(read_secret "$secret")" == "$(sudo cat "$ENV_FILE")" ]]; then return; fi
  log "Saving the secrets file in Secret Manager ($secret)"
  local token
  token=$(access_token)
  sudo cat "$ENV_FILE" |
    python3 -c 'import base64, json, sys; print(json.dumps({"payload": {"data": base64.b64encode(sys.stdin.buffer.read()).decode()}}))' |
    curl -fsS -o /dev/null -X POST -H @<(printf 'Authorization: Bearer %s' "$token") \
      -H 'Content-Type: application/json' --data-binary @- \
      "https://secretmanager.googleapis.com/v1/$secret:addVersion"
}

# --- Managed data ------------------------------------------------------------------------------
uses_cloud_sql() { [[ -n "$(setting POSTGRES_HOST)" && "$(setting POSTGRES_HOST)" != postgres ]]; }
uses_cloud_storage() { [[ "$(setting S3_ENDPOINT)" == https://storage.googleapis.com ]]; }

# The local database and MinIO run only until their data has moved.
choose_profiles() {
  local profiles=()
  if ! uses_cloud_sql; then profiles+=(--profile local-db); fi
  if ! uses_cloud_storage; then profiles+=(--profile local-storage); fi
  COMPOSE=(sudo docker compose -f "$REPO_DIR/deploy/gcp/compose.yaml" --env-file "$ENV_FILE"
    ${profiles[@]+"${profiles[@]}"})
}

# Runs a command in a throwaway container with the given variables (a file, so no secret appears
# on a command line).
with_env() {
  local env_file
  env_file=$(sudo mktemp)
  sudo chmod 600 "$env_file"
  printf '%s\n' "${@:2:$1}" | sudo tee "$env_file" >/dev/null
  shift "$(($1 + 1))"
  local status=0
  sudo docker run --rm -i --env-file "$env_file" "$@" || status=$?
  sudo shred -u "$env_file"
  return "$status"
}

cloud_sql() {
  with_env 5 "PGHOST=$(setting POSTGRES_HOST)" "PGUSER=$(setting POSTGRES_USER || true)" \
    "PGPASSWORD=$(setting POSTGRES_PASSWORD)" PGDATABASE=device_management PGSSLMODE=require \
    "$PG_IMAGE" "$@"
}

# Copies the database to Cloud SQL once, with the services stopped, and checks every table's row
# count. Refuses to overwrite a Cloud SQL database that already has tables.
move_database() {
  local marker="$STATE_DIR/moved-to-cloud-sql"
  if ! uses_cloud_sql || sudo test -f "$marker"; then return; fi
  if [[ -z "$(setting POSTGRES_USER)" ]]; then save_setting POSTGRES_USER dmp_user; fi
  local existing
  existing=$(cloud_sql psql -Atc "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')")
  if ! sudo docker volume inspect dmp-demo_postgres_data >/dev/null 2>&1; then
    log "Using Cloud SQL from the start (no local database to copy)"
    sudo touch "$marker"
    return
  fi
  if [[ "$existing" != 0 ]]; then
    echo "Cloud SQL already holds $existing tables that setup.sh did not copy; not overwriting them." >&2
    echo "Empty the database, or create $marker if it already holds this platform's data." >&2
    return 1
  fi
  log "Moving the database to Cloud SQL (the services stop for a few minutes)"
  local local_db=("${COMPOSE[@]}" --profile local-db)
  "${local_db[@]}" stop device-simulator device-api firmware-api telemetry-api 2>/dev/null || true
  "${local_db[@]}" up -d --wait postgres
  "${local_db[@]}" exec -T postgres pg_dump -U "$(setting POSTGRES_USER)" -d device_management \
    -Fc --no-owner --no-privileges |
    cloud_sql pg_restore --no-owner --no-privileges --exit-on-error -d device_management

  local table source copied mismatch=0
  local tables
  tables=$("${local_db[@]}" exec -T postgres psql -U "$(setting POSTGRES_USER)" -d device_management -Atc \
    "SELECT quote_ident(table_schema) || '.' || quote_ident(table_name) FROM information_schema.tables WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')")
  for table in $tables; do
    source=$("${local_db[@]}" exec -T postgres psql -U "$(setting POSTGRES_USER)" -d device_management -Atc "SELECT count(*) FROM $table")
    copied=$(cloud_sql psql -Atc "SELECT count(*) FROM $table")
    if [[ "$source" != "$copied" ]]; then
      echo "Row counts differ for $table: $source here, $copied in Cloud SQL" >&2
      mismatch=1
    fi
  done
  if [[ "$mismatch" == 1 ]]; then return 1; fi
  echo "Copied $(wc -w <<<"$tables") tables; row counts match"
  sudo touch "$marker"
  "${local_db[@]}" stop postgres
  "${local_db[@]}" rm -f postgres
}

# Copies the firmware images from MinIO to the Cloud Storage bucket once and checks the count.
move_firmware_files() {
  local marker="$STATE_DIR/moved-to-cloud-storage"
  if ! uses_cloud_storage || sudo test -f "$marker"; then return; fi
  if ! sudo docker volume inspect dmp-demo_minio_data >/dev/null 2>&1; then
    sudo touch "$marker"
    return
  fi
  log "Copying firmware images from MinIO to gs://$(setting FIRMWARE_S3_BUCKET)"
  local local_storage=("${COMPOSE[@]}" --profile local-storage)
  # Recreated so it joins the current network under its service name (data is on its volume).
  "${local_storage[@]}" up -d --force-recreate minio
  local work=/var/tmp/dmp-firmware-copy
  sudo rm -rf "$work" && sudo install -d -m 700 "$work"
  # MinIO configures itself and restarts once before it answers: retry for up to 2 minutes.
  local attempt
  for attempt in $(seq 1 24); do
    if with_env 2 "AWS_ACCESS_KEY_ID=$(setting MINIO_ROOT_USER)" "AWS_SECRET_ACCESS_KEY=$(setting MINIO_ROOT_PASSWORD)" \
      --network dmp-demo_default -v "$work:/data" "$AWS_CLI_IMAGE" \
      s3 sync s3://firmware-artifacts /data --endpoint-url http://minio:9000 --only-show-errors; then
      break
    fi
    if ((attempt == 24)); then return 1; fi
    sleep 5
  done
  local gcs_env=("AWS_ACCESS_KEY_ID=$(setting S3_ACCESS_KEY_ID)" "AWS_SECRET_ACCESS_KEY=$(setting S3_SECRET_ACCESS_KEY)"
    AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required)
  with_env 4 "${gcs_env[@]}" -v "$work:/data" "$AWS_CLI_IMAGE" \
    s3 sync /data "s3://$(setting FIRMWARE_S3_BUCKET)" --endpoint-url https://storage.googleapis.com \
    --region "$(setting S3_REGION)" --only-show-errors
  local here there
  here=$(sudo find "$work" -type f | wc -l)
  there=$(with_env 4 "${gcs_env[@]}" "$AWS_CLI_IMAGE" s3 ls --recursive \
    "s3://$(setting FIRMWARE_S3_BUCKET)" --endpoint-url https://storage.googleapis.com \
    --region "$(setting S3_REGION)" | wc -l)
  sudo rm -rf "$work"
  if (( there < here )); then
    echo "Only $there of $here firmware images are in the bucket" >&2
    return 1
  fi
  echo "Copied $here firmware images"
  sudo touch "$marker"
  "${local_storage[@]}" stop minio
  "${local_storage[@]}" rm -f minio
}

# Once firmware-api signs with the KMS key, the private keys used before are deleted: their
# public keys stay, so the firmware they signed still verifies, but nobody can sign with them.
retire_firmware_private_keys() {
  local key_dir=/var/lib/docker/volumes/dmp-demo_firmware_keys/_data
  if [[ -z "$(setting FIRMWARE_SIGNING_KMS_KEY)" ]] ||
    [[ -z "$(sudo find "$key_dir" -name '*.private.pem' 2>/dev/null)" ]]; then
    return
  fi
  local logs
  logs=$("${COMPOSE[@]}" logs firmware-api 2>/dev/null || true)
  if ! grep -q "Signing with Cloud KMS key" <<<"$logs"; then
    echo "firmware-api does not sign with the KMS key yet; keeping the old private keys" >&2
    return
  fi
  log "firmware-api signs with the KMS key; deleting the old private signing keys"
  sudo find "$key_dir" -name '*.private.pem' -exec shred -u {} +
}

start_platform() {
  log "Building images (the first run takes about 15 minutes)"
  for service in "${BUILD_ORDER[@]}"; do
    echo "--- $service"
    "${COMPOSE[@]}" build "$service"
  done
  recreate_old_network
  move_database
  move_firmware_files
  log "Starting the platform"
  # Recreate containers: deploy.sh replaces the code folder, and containers still running would
  # keep using the old copies of mounted config files. Data lives in volumes and is kept.
  "${COMPOSE[@]}" up -d --force-recreate --remove-orphans
}

wait_until_ready() {
  local host
  host=$(setting SITE_HOST)
  log "Waiting for https://$host (HTTPS certificate and services)"
  for _ in $(seq 1 90); do
    if curl -fsS -o /dev/null "https://$host/" &&
      curl -fsS -o /dev/null "https://$host/api/v1/firmware/signing-key/public-keys"; then
      return 0
    fi
    sleep 10
  done
  echo "Not ready after 15 minutes. Check: ${COMPOSE[*]} ps / logs caddy firmware-api" >&2
  return 1
}

print_summary() {
  local host key_id
  host=$(setting SITE_HOST)
  if [[ -n "$(setting FIRMWARE_SIGNING_KMS_KEY)" ]]; then
    key_id="Cloud KMS, $(setting FIRMWARE_SIGNING_KMS_KEY)"
  else
    key_id=$("${COMPOSE[@]}" exec -T firmware-api cat /var/lib/firmware-api/keys/current 2>/dev/null || echo unknown)
  fi
  cat <<EOF

========================================================================
 Platform is running

 Admin portal:   https://$host
 Sign in:        admin@example.com
 Password:       $(setting ADMIN_USER_PASSWORD)
                 (operator@example.com and viewer@example.com: see $ENV_FILE)
 Signing key:    $key_id

 Grafana, Prometheus, Jaeger and the device control page are not public.
 Open them from your laptop with:  deploy/gcp/tunnel.sh

 Device CA key:  $(if [[ -n "$(setting DEVICE_CA_KMS_KEY)" ]]; then echo "Cloud KMS, $(setting DEVICE_CA_KMS_KEY)"; else echo "file on this server (dmp-demo_device_ca volume)"; fi)

 Database:       $(if uses_cloud_sql; then echo "Cloud SQL ($(setting POSTGRES_HOST), backups and point-in-time recovery)"; else echo "postgres container"; fi)
 Firmware files: $(if uses_cloud_storage; then echo "gs://$(setting FIRMWARE_S3_BUCKET)"; else echo "MinIO container"; fi)
 Secrets:        $ENV_FILE$(if [[ -n "$(setting ENV_SECRET)" ]]; then echo ", kept in Secret Manager"; fi)
========================================================================
EOF
}

install_docker
add_swap
restore_secrets
create_secrets
merge_incoming
add_missing_secrets
save_ca_key_setting
backup_secrets
install_metadata_guard
choose_profiles
start_platform
wait_until_ready
retire_ca_key_file
retire_firmware_private_keys
print_summary
