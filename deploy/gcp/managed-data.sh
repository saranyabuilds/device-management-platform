#!/usr/bin/env bash
# Moves the platform's data to managed Google Cloud services. deploy.sh runs it from your laptop
# once the server is reachable (after device-ca-kms.sh, whose key ring and service account it
# reuses), before setup.sh:
#
#   Cloud SQL       PostgreSQL 16 on a private IP in the default network (private services
#                   access), daily backups kept 7 days and point-in-time recovery; replaces the
#                   postgres container
#   Cloud Storage   bucket <project>-<vm>-firmware for firmware images, used through its S3 API
#                   with an HMAC key of service account <vm>-firmware-store, which may use only
#                   that bucket; replaces MinIO
#   Secret Manager  secret <vm>-env holds the server's secrets file; the server's account may
#                   read it and add versions, nothing else
#   Cloud KMS       key firmware-signing (RSA 2048, HSM) signs firmware; the server's account may
#                   sign with it and add versions (rotation), nothing else
#
# Settings for the server go to /opt/dmp-demo/incoming.env over SSH input (never on a command
# line); setup.sh merges them into the secrets file and moves the data across once.
#
# Needs PROJECT, REGION, ZONE and VM in the environment (deploy.sh sets them).
# Options: DB_TIER [db-f1-micro], CA_KMS_PROTECTION [hsm] (also used for the firmware key).
set -euo pipefail

: "${PROJECT:?}" "${REGION:?}" "${ZONE:?}" "${VM:?}"
KEYRING="${CA_KMS_KEYRING:-$VM}"
PROTECTION="${CA_KMS_PROTECTION:-hsm}"
SERVER_ACCOUNT="$VM-device-ca@$PROJECT.iam.gserviceaccount.com"
STORE_ACCOUNT="$VM-firmware-store@$PROJECT.iam.gserviceaccount.com"
DB_INSTANCE="$VM-db"
DB_TIER="${DB_TIER:-db-f1-micro}"
DB_NAME=device_management
DB_USER=dmp_user
PEERING_RANGE=google-managed-services-default
BUCKET="$PROJECT-$VM-firmware"
SECRET="$VM-env"
SIGNING_KEY=firmware-signing
ROTATOR_ROLE=dmpSigningKeyRotator
ENV_FILE=/opt/dmp-demo/demo.env
INCOMING=/opt/dmp-demo/incoming.env

GC=(gcloud --project "$PROJECT" --quiet)
log() { printf '\n==> %s\n' "$*" >&2; }
exists() { "${GC[@]}" "$@" >/dev/null 2>&1; }
# A new service account takes a few seconds to appear everywhere: retry for up to 2 minutes.
retry() {
  local attempt
  for attempt in 1 2 3 4 5 6 7 8; do
    if "$@"; then return 0; fi
    echo "Retrying in 15 seconds ($attempt/8)" >&2
    sleep 15
  done
  "$@"
}
on_server() { "${GC[@]}" compute ssh --tunnel-through-iap "$VM" --zone "$ZONE" --command "$1"; }

# A setting from the server's secrets file (empty if missing), read without printing it.
server_setting() {
  on_server "sudo grep -E '^$1=' $ENV_FILE 2>/dev/null | head -1 | cut -d= -f2-" 2>/dev/null | tr -d '\r'
}

# Lines NAME=VALUE on stdin are appended to the server's incoming file (mode 600).
send_settings() {
  on_server "sudo install -d -m 700 /opt/dmp-demo && sudo sh -c 'umask 077; cat >> $INCOMING'" >/dev/null
}

enable_apis() {
  log "Enabling Cloud SQL, Service Networking, Cloud Storage and Secret Manager"
  "${GC[@]}" services enable sqladmin.googleapis.com servicenetworking.googleapis.com \
    storage.googleapis.com secretmanager.googleapis.com cloudkms.googleapis.com iam.googleapis.com >&2
  # The service account was created for the device CA; it is now the server's identity.
  "${GC[@]}" iam service-accounts update "$SERVER_ACCOUNT" \
    --display-name "Server identity for $VM (device CA, firmware signing, secrets)" >/dev/null 2>&1 || true
}

# --- Cloud KMS: firmware signing ------------------------------------------------------------
firmware_signing_key() {
  if ! exists kms keys describe "$SIGNING_KEY" --location "$REGION" --keyring "$KEYRING"; then
    log "Creating KMS key $SIGNING_KEY ($PROTECTION) for firmware signing"
    "${GC[@]}" kms keys create "$SIGNING_KEY" --location "$REGION" --keyring "$KEYRING" \
      --purpose asymmetric-signing --default-algorithm rsa-sign-pkcs1-2048-sha256 \
      --protection-level "$PROTECTION" >&2
  fi
  # Rotation adds a key version: no predefined role allows that without also allowing
  # destruction or policy changes, so a custom role grants exactly it.
  if ! exists iam roles describe "$ROTATOR_ROLE" --project "$PROJECT"; then
    log "Creating role $ROTATOR_ROLE (add and list key versions)"
    "${GC[@]}" iam roles create "$ROTATOR_ROLE" --project "$PROJECT" \
      --title "DMP signing key rotator" --stage GA \
      --permissions cloudkms.cryptoKeys.get,cloudkms.cryptoKeyVersions.create,cloudkms.cryptoKeyVersions.get,cloudkms.cryptoKeyVersions.list >&2
  fi
  local role
  for role in roles/cloudkms.signerVerifier "projects/$PROJECT/roles/$ROTATOR_ROLE"; do
    "${GC[@]}" kms keys add-iam-policy-binding "$SIGNING_KEY" --location "$REGION" \
      --keyring "$KEYRING" --member "serviceAccount:$SERVER_ACCOUNT" --role "$role" >/dev/null
  done
  printf 'FIRMWARE_SIGNING_KMS_KEY=%s\n' \
    "projects/$PROJECT/locations/$REGION/keyRings/$KEYRING/cryptoKeys/$SIGNING_KEY"
}

# --- Secret Manager: the secrets file ---------------------------------------------------------
secrets_store() {
  if ! exists secrets describe "$SECRET"; then
    log "Creating secret $SECRET (the server's secrets file is kept there)"
    "${GC[@]}" secrets create "$SECRET" --replication-policy automatic >&2
  fi
  local role
  for role in roles/secretmanager.secretAccessor roles/secretmanager.secretVersionAdder; do
    "${GC[@]}" secrets add-iam-policy-binding "$SECRET" \
      --member "serviceAccount:$SERVER_ACCOUNT" --role "$role" >/dev/null
  done
  printf 'ENV_SECRET=projects/%s/secrets/%s\n' "$PROJECT" "$SECRET"
}

# --- Cloud Storage: firmware images ---------------------------------------------------------
firmware_bucket() {
  if ! exists storage buckets describe "gs://$BUCKET"; then
    log "Creating bucket gs://$BUCKET (private, uniform access, versioned)"
    "${GC[@]}" storage buckets create "gs://$BUCKET" --location "$REGION" \
      --uniform-bucket-level-access --public-access-prevention >&2
    "${GC[@]}" storage buckets update "gs://$BUCKET" --versioning >&2
  fi
  if ! exists iam service-accounts describe "$STORE_ACCOUNT"; then
    log "Creating service account $STORE_ACCOUNT (may only use the firmware bucket)"
    "${GC[@]}" iam service-accounts create "$VM-firmware-store" \
      --display-name "Firmware store for $VM" >&2
  fi
  retry "${GC[@]}" storage buckets add-iam-policy-binding "gs://$BUCKET" \
    --member "serviceAccount:$STORE_ACCOUNT" --role roles/storage.objectAdmin >/dev/null
  printf 'FIRMWARE_S3_BUCKET=%s\nS3_ENDPOINT=https://storage.googleapis.com\nS3_REGION=%s\nS3_SERVER_SIDE_ENCRYPTION=none\n' \
    "$BUCKET" "$REGION"
  # The HMAC secret is shown once: create a key only when the server has none.
  if [[ -n "$(server_setting S3_ACCESS_KEY_ID)" ]]; then return; fi
  log "Creating an HMAC key for $STORE_ACCOUNT"
  local key
  key=$(retry "${GC[@]}" storage hmac create "$STORE_ACCOUNT" --format 'value(metadata.accessId,secret)')
  awk '{ printf "S3_ACCESS_KEY_ID=%s\nS3_SECRET_ACCESS_KEY=%s\n", $1, $2 }' <<<"$key"
}

# --- Cloud SQL ----------------------------------------------------------------------------
private_services_access() {
  if ! exists compute addresses describe "$PEERING_RANGE" --global; then
    log "Reserving an address range for Google services in the default network"
    "${GC[@]}" compute addresses create "$PEERING_RANGE" --global --purpose VPC_PEERING \
      --prefix-length 20 --network default >&2
  fi
  local peerings
  peerings=$("${GC[@]}" services vpc-peerings list --network default --format 'value(service)' 2>/dev/null || true)
  if ! grep -q servicenetworking.googleapis.com <<<"$peerings"; then
    log "Connecting the default network to Google services (private services access)"
    "${GC[@]}" services vpc-peerings connect --service servicenetworking.googleapis.com \
      --ranges "$PEERING_RANGE" --network default >&2
  fi
}

database() {
  private_services_access
  if ! exists sql instances describe "$DB_INSTANCE"; then
    log "Creating Cloud SQL instance $DB_INSTANCE ($DB_TIER, PostgreSQL 16, private IP; about 10 minutes)"
    "${GC[@]}" sql instances create "$DB_INSTANCE" --database-version POSTGRES_16 \
      --edition enterprise --tier "$DB_TIER" --region "$REGION" \
      --network default --no-assign-ip --ssl-mode ENCRYPTED_ONLY \
      --storage-type SSD --storage-size 10GB --storage-auto-increase \
      --backup-start-time 03:00 --retained-backups-count 7 --enable-point-in-time-recovery \
      --database-flags max_connections=60 >&2
  fi
  if ! exists sql databases describe "$DB_NAME" --instance "$DB_INSTANCE"; then
    "${GC[@]}" sql databases create "$DB_NAME" --instance "$DB_INSTANCE" >&2
  fi

  # The database password is the server's POSTGRES_PASSWORD (a new one on a first deploy). It
  # goes to the Cloud SQL API in a request body read from stdin, not on a command line.
  local password new=0
  password=$(server_setting POSTGRES_PASSWORD)
  if [[ -z "$password" ]]; then
    password=$(openssl rand -hex 16)
    new=1
  fi
  log "Setting the password of database user $DB_USER"
  local api="https://sqladmin.googleapis.com/v1/projects/$PROJECT/instances/$DB_INSTANCE/users"
  local token status
  token=$(gcloud auth print-access-token)
  status=$(printf '{"name":"%s","password":"%s"}' "$DB_USER" "$password" |
    curl -sS -o /dev/null -w '%{http_code}' -X POST "$api" -H "Authorization: Bearer $token" \
      -H 'Content-Type: application/json' --data-binary @-)
  if [[ "$status" == 409 ]]; then
    status=$(printf '{"name":"%s","password":"%s"}' "$DB_USER" "$password" |
      curl -sS -o /dev/null -w '%{http_code}' -X PUT "$api?name=$DB_USER" \
        -H "Authorization: Bearer $token" -H 'Content-Type: application/json' --data-binary @-)
  fi
  if [[ "$status" != 200 ]]; then
    echo "Could not set the database password (HTTP $status)" >&2
    return 1
  fi
  if [[ "$new" == 1 ]]; then printf 'POSTGRES_PASSWORD=%s\n' "$password"; fi

  local address
  address=$("${GC[@]}" sql instances describe "$DB_INSTANCE" --format json |
    python3 -c 'import json, sys; print(next(a["ipAddress"] for a in json.load(sys.stdin)["ipAddresses"] if a["type"] == "PRIVATE"))')
  printf 'POSTGRES_HOST=%s\nPOSTGRES_JDBC_SSLMODE=require\nPOSTGRES_NODE_SSLMODE=no-verify\n' "$address"
}

main() {
  enable_apis
  # Everything is prepared before anything is sent, so a failure part-way sends nothing.
  # The settings collect in a private temporary file (not $(...), whose failures bash 3.2, the
  # macOS default, would not stop on).
  SETTINGS=$(mktemp)
  chmod 600 "$SETTINGS"
  trap 'rm -f "$SETTINGS"' EXIT
  {
    firmware_signing_key
    secrets_store
    firmware_bucket
    database
  } >"$SETTINGS"
  grep -v '^$' "$SETTINGS" | send_settings
  log "Managed services ready; setup.sh moves the data across"
}

main "$@"
