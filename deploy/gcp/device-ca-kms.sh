#!/usr/bin/env bash
# Keeps the device CA key in Cloud KMS. deploy.sh runs it from your laptop:
#
#   device-ca-kms.sh account   before the server exists: APIs, service account, key ring
#   device-ca-kms.sh key       once the server runs: the KMS key (imported or new), access to it,
#                              and the server's service account. Prints DEVICE_CA_KMS_KEY=<version>
#                              as its last line.
#
# The key is created with HSM protection (CA_KMS_PROTECTION=software for the cheaper software
# level). If the server already has a CA key file (deployments from before this script), that key
# is imported into KMS, so existing device certificates stay valid: it is wrapped on the server
# with the import job's public key, and only the wrapped copy, which only KMS can open, leaves the
# server. setup.sh deletes the file once device-api has started with the KMS key. Otherwise KMS
# generates the key, and it never exists outside KMS.
#
# Needs PROJECT, REGION, ZONE and VM in the environment (deploy.sh sets them).
set -euo pipefail

: "${PROJECT:?}" "${REGION:?}" "${ZONE:?}" "${VM:?}"
KEYRING="${CA_KMS_KEYRING:-$VM}"
KEY="${CA_KMS_KEY:-device-ca}"
PROTECTION="${CA_KMS_PROTECTION:-hsm}"
SERVICE_ACCOUNT="$VM-device-ca@$PROJECT.iam.gserviceaccount.com"
# Docker volume with the CA certificate (and, before the import, the CA key file).
CA_VOLUME_DIR="/var/lib/docker/volumes/dmp-demo_device_ca/_data"

GC=(gcloud --project "$PROJECT" --quiet)
KMS=(--location "$REGION" --keyring "$KEYRING")
log() { printf '\n==> %s\n' "$*" >&2; }
exists() { "${GC[@]}" "$@" >/dev/null 2>&1; }
on_server() { "${GC[@]}" compute ssh --tunnel-through-iap "$VM" --zone "$ZONE" --command "$1"; }

prepare_account() {
  "${GC[@]}" services enable cloudkms.googleapis.com iam.googleapis.com >&2
  if ! exists iam service-accounts describe "$SERVICE_ACCOUNT"; then
    log "Creating service account $SERVICE_ACCOUNT (may only sign with the device CA key)"
    "${GC[@]}" iam service-accounts create "$VM-device-ca" \
      --display-name "Device CA signer for $VM" >&2
  fi
  if ! exists kms keyrings describe "$KEYRING" --location "$REGION"; then
    log "Creating KMS key ring $KEYRING in $REGION"
    "${GC[@]}" kms keyrings create "$KEYRING" --location "$REGION" >&2
  fi
}

wait_for_ssh() {
  for _ in $(seq 1 30); do
    if on_server true >/dev/null 2>&1; then return 0; fi
    sleep 10
  done
  echo "Cannot reach $VM over SSH" >&2
  return 1
}

# The server runs as the device CA service account, with the cloud-platform scope (access is then
# limited by IAM: this account may only use the device CA key). Changing it stops the server.
use_service_account() {
  local current scopes
  current=$("${GC[@]}" compute instances describe "$VM" --zone "$ZONE" --format='value(serviceAccounts[0].email)')
  scopes=$("${GC[@]}" compute instances describe "$VM" --zone "$ZONE" --format='value(serviceAccounts[0].scopes)')
  if [[ "$current" == "$SERVICE_ACCOUNT" && "$scopes" == *cloud-platform* ]]; then
    return
  fi
  log "Switching $VM to service account $SERVICE_ACCOUNT (the server restarts, about 2 minutes)"
  "${GC[@]}" compute instances stop "$VM" --zone "$ZONE" >&2
  "${GC[@]}" compute instances set-service-account "$VM" --zone "$ZONE" \
    --service-account "$SERVICE_ACCOUNT" --scopes cloud-platform >&2
  "${GC[@]}" compute instances start "$VM" --zone "$ZONE" >&2
  wait_for_ssh
}

server_has_key_file() {
  on_server "sudo test -s $CA_VOLUME_DIR/ca.key" >/dev/null 2>&1
}

enabled_version() {
  "${GC[@]}" kms keys versions list "${KMS[@]}" --key "$KEY" \
    --filter 'state=ENABLED' --sort-by '~createTime' --format 'value(name)' 2>/dev/null | head -1
}

wait_for_state() { # <describe command...> <wanted state>
  local wanted="${*: -1}" state
  for _ in $(seq 1 60); do
    state=$("${GC[@]}" "${@:1:$#-1}" --format 'value(state)')
    if [[ "$state" == "$wanted" ]]; then return 0; fi
    if [[ "$state" == *FAILED* || "$state" == DESTROYED ]]; then
      echo "KMS reports $state" >&2
      return 1
    fi
    sleep 5
  done
  echo "Timed out waiting for state $wanted" >&2
  return 1
}

import_server_key() {
  local job work
  job="ca-import-$(date +%Y%m%d%H%M%S)"
  # Holds only the import job's public key and the wrapped key, which only KMS can open.
  work=$(mktemp -d)
  log "Importing the server's existing device CA key into KMS (devices keep their certificates)"
  "${GC[@]}" kms import-jobs create "$job" "${KMS[@]}" \
    --import-method rsa-oaep-3072-sha256-aes-256 --protection-level "$PROTECTION" >&2
  wait_for_state kms import-jobs describe "$job" "${KMS[@]}" ACTIVE
  "${GC[@]}" kms import-jobs describe "$job" "${KMS[@]}" --format 'value(publicKey.pem)' >"$work/job.pem"
  "${GC[@]}" compute scp --tunnel-through-iap "$work/job.pem" "$VM:ca-import-job.pem" --zone "$ZONE" >&2

  # On the server: wrap the key (RSA-OAEP over a one-time AES key, AES key wrap over the key).
  # The plain key and the AES key stay in a private temporary folder that is removed at once.
  on_server "set -euo pipefail
    tmp=\$(sudo mktemp -d)
    trap 'sudo rm -rf \"\$tmp\" ~/ca-import-job.pem' EXIT
    # KMS wants PKCS#8 DER with the public key. device-api's file holds only the private value,
    # and 'openssl pkey -outform DER' would write the older SEC1 form: rebuild it with openssl ec.
    sudo sh -c \"openssl ec -in $CA_VOLUME_DIR/ca.key -outform PEM 2>/dev/null |
      openssl pkcs8 -topk8 -nocrypt -outform DER -out \$tmp/key.der\"
    size=\$(sudo stat -c %s \"\$tmp/key.der\")
    if [ \"\$size\" -lt 130 ]; then echo \"CA key in unexpected form (\$size bytes)\" >&2; exit 1; fi
    sudo openssl rand -out \"\$tmp/aes.bin\" 32
    sudo openssl pkeyutl -encrypt -pubin -inkey ~/ca-import-job.pem -in \"\$tmp/aes.bin\" \
      -out \"\$tmp/wrapped-aes.bin\" -pkeyopt rsa_padding_mode:oaep \
      -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha256
    sudo openssl enc -id-aes256-wrap-pad -iv A65959A6 \
      -K \"\$(sudo od -An -v -tx1 \"\$tmp/aes.bin\" | tr -d ' \\n')\" \
      -in \"\$tmp/key.der\" -out \"\$tmp/wrapped-key.bin\"
    sudo cat \"\$tmp/wrapped-aes.bin\" \"\$tmp/wrapped-key.bin\" > ~/ca-wrapped.bin" >&2
  "${GC[@]}" compute scp --tunnel-through-iap "$VM:ca-wrapped.bin" "$work/ca-wrapped.bin" --zone "$ZONE" >&2
  on_server "rm -f ~/ca-wrapped.bin" >&2

  "${GC[@]}" kms keys versions import "${KMS[@]}" --key "$KEY" --import-job "$job" \
    --algorithm ec-sign-p256-sha256 --wrapped-key-file "$work/ca-wrapped.bin" >&2
  rm -rf "$work"
  local version
  for _ in $(seq 1 60); do
    version=$(enabled_version)
    [[ -n "$version" ]] && break
    sleep 5
  done
  if [[ -z "${version:-}" ]]; then
    echo "The imported key version did not become ENABLED" >&2
    return 1
  fi
}

prepare_key() {
  wait_for_ssh
  use_service_account
  if ! exists kms keys describe "$KEY" "${KMS[@]}"; then
    if server_has_key_file; then
      log "Creating KMS key $KEY ($PROTECTION) for the existing device CA key"
      "${GC[@]}" kms keys create "$KEY" "${KMS[@]}" --purpose asymmetric-signing \
        --default-algorithm ec-sign-p256-sha256 --protection-level "$PROTECTION" \
        --skip-initial-version-creation --import-only >&2
    else
      log "Creating KMS key $KEY ($PROTECTION); KMS generates the device CA key"
      "${GC[@]}" kms keys create "$KEY" "${KMS[@]}" --purpose asymmetric-signing \
        --default-algorithm ec-sign-p256-sha256 --protection-level "$PROTECTION" >&2
    fi
  fi
  if [[ -z "$(enabled_version)" ]]; then
    if ! server_has_key_file; then
      echo "KMS key $KEY has no enabled version and the server has no CA key to import" >&2
      exit 1
    fi
    import_server_key
  fi
  # signerVerifier: sign and read the public key with this key, nothing else.
  "${GC[@]}" kms keys add-iam-policy-binding "$KEY" "${KMS[@]}" \
    --member "serviceAccount:$SERVICE_ACCOUNT" --role roles/cloudkms.signerVerifier >/dev/null
  echo "DEVICE_CA_KMS_KEY=$(enabled_version)"
}

case "${1:-}" in
  account) prepare_account ;;
  key) prepare_key ;;
  *)
    echo "Usage: $0 account|key" >&2
    exit 2
    ;;
esac
