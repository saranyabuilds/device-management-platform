#!/usr/bin/env bash
# Sets up and starts the whole platform on an Ubuntu server. deploy.sh runs it on the GCP server
# after copying the code; you can also run it there by hand.
#
# Safe to run again: secrets, data and firmware signing keys from earlier runs are kept.
#
# Options (environment variables):
#   DOMAIN=demo.example.com   use your own domain (its DNS must point at this server);
#                             default <server-ip>.sslip.io, which needs no DNS setup
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATE_DIR=/opt/dmp-demo
ENV_FILE="$STATE_DIR/demo.env"
COMPOSE=(sudo docker compose -f "$REPO_DIR/deploy/gcp/compose.yaml" --env-file "$ENV_FILE")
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

setting() { sudo grep -E "^$1=" "$ENV_FILE" | head -1 | cut -d= -f2-; }

start_platform() {
  log "Building images (the first run takes about 15 minutes)"
  for service in "${BUILD_ORDER[@]}"; do
    echo "--- $service"
    "${COMPOSE[@]}" build "$service"
  done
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
  key_id=$("${COMPOSE[@]}" exec -T firmware-api cat /var/lib/firmware-api/keys/current 2>/dev/null || echo unknown)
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

 Back up the firmware signing keys (firmware is unverifiable without them):
   sudo docker run --rm -v dmp-demo_firmware_keys:/keys:ro -v "\$PWD":/backup alpine \\
     tar czf /backup/signing-keys.tgz -C /keys .
========================================================================
EOF
}

install_docker
add_swap
create_secrets
add_missing_secrets
start_platform
wait_until_ready
print_summary
