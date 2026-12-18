#!/usr/bin/env bash
# Deploys the demo platform to one Google Cloud server. Run it from your laptop, in the repo:
#
#   deploy/gcp/deploy.sh
#
# The first run creates a static IP address, firewall rules and the server, then copies the
# code and runs setup.sh there. SSH reaches the server only through Identity-Aware Proxy (IAP):
# port 22 is closed to the internet and open only to Google's IAP range. Later runs only copy the code and restart what changed.
#
# Needs the gcloud CLI, signed in (gcloud auth login) with a project selected
# (gcloud config set project <id>). Settings (environment variables, defaults in brackets):
#   GCP_PROJECT   [gcloud's current project]
#   GCP_REGION    [us-central1]
#   GCP_ZONE      [us-central1-a]
#   VM_NAME       [dmp-demo]
#   MACHINE_TYPE  [e2-standard-2]  2 vCPUs, 8 GB memory
#   DISK_SIZE     [30GB]
#   DOMAIN        your own domain instead of <ip>.sslip.io (first run only)
#   CA_KMS        [on]  keep the device CA key in Cloud KMS (device-ca-kms.sh); off keeps a key
#                       file on the server
#   CA_KMS_PROTECTION [hsm]  or software
#   MANAGED_DATA  [on]  Cloud SQL, Cloud Storage, Secret Manager and a KMS firmware signing key
#                       (managed-data.sh); needs CA_KMS=on. off keeps Postgres and MinIO on the
#                       server
#   DB_TIER       [db-f1-micro]  Cloud SQL machine type
set -euo pipefail

if ! command -v gcloud >/dev/null 2>&1; then
  echo "gcloud not found. Install the Google Cloud CLI, or open a new terminal after installing it." >&2
  exit 1
fi

PROJECT="${GCP_PROJECT:-$(gcloud config get-value project 2>/dev/null || true)}"
REGION="${GCP_REGION:-us-central1}"
ZONE="${GCP_ZONE:-us-central1-a}"
VM="${VM_NAME:-dmp-demo}"
MACHINE="${MACHINE_TYPE:-e2-standard-2}"
DISK="${DISK_SIZE:-30GB}"
ADDRESS_NAME="$VM-ip"
FIREWALL_RULE="$VM-allow-web"
SSH_ALLOW_RULE="$VM-allow-iap-ssh"
SSH_DENY_RULE="$VM-deny-ssh"
IAP_RANGE="35.235.240.0/20"
NETWORK_TAG="$VM-web"
REMOTE_DIR="device-management-platform"

if [[ -z "$PROJECT" ]]; then
  echo "No GCP project selected. Run: gcloud config set project <project-id>" >&2
  exit 1
fi

GC=(gcloud --project "$PROJECT" --quiet)
log() { printf '\n==> %s\n' "$*"; }
exists() { "${GC[@]}" "$@" >/dev/null 2>&1; }
SSH=("${GC[@]}" compute ssh --tunnel-through-iap)
SCP=("${GC[@]}" compute scp --tunnel-through-iap)

log "Project $PROJECT, server $VM in $ZONE"
"${GC[@]}" services enable compute.googleapis.com iap.googleapis.com

CA_KMS="${CA_KMS:-on}"
MANAGED_DATA="${MANAGED_DATA:-on}"
if [[ "$MANAGED_DATA" == on && "$CA_KMS" != on ]]; then
  echo "MANAGED_DATA=on needs CA_KMS=on (the server's service account comes with it)" >&2
  exit 1
fi
CA_SCRIPT="$(dirname "${BASH_SOURCE[0]}")/device-ca-kms.sh"
DATA_SCRIPT="$(dirname "${BASH_SOURCE[0]}")/managed-data.sh"
export PROJECT REGION ZONE VM
SERVICE_ACCOUNT_OPTIONS=()
if [[ "$CA_KMS" == on ]]; then
  log "Preparing Cloud KMS for the device CA key"
  "$CA_SCRIPT" account
  SERVICE_ACCOUNT_OPTIONS=(--service-account "$VM-device-ca@$PROJECT.iam.gserviceaccount.com"
    --scopes cloud-platform)
fi

if ! exists compute addresses describe "$ADDRESS_NAME" --region "$REGION"; then
  log "Reserving a static IP address (the site address stays the same after a restart)"
  "${GC[@]}" compute addresses create "$ADDRESS_NAME" --region "$REGION"
fi
IP=$("${GC[@]}" compute addresses describe "$ADDRESS_NAME" --region "$REGION" --format='value(address)')

if ! exists compute firewall-rules describe "$FIREWALL_RULE"; then
  log "Opening HTTP and HTTPS (only) to the internet"
  "${GC[@]}" compute firewall-rules create "$FIREWALL_RULE" \
    --network default --direction INGRESS --action ALLOW \
    --rules tcp:80,tcp:443,udp:443 \
    --source-ranges 0.0.0.0/0 --target-tags "$NETWORK_TAG"
fi

# SSH only through IAP. The project's default-allow-ssh rule (priority 65534) opens port 22 to
# everyone; these two rules take precedence over it for this server without changing it.
if ! exists compute firewall-rules describe "$SSH_ALLOW_RULE"; then
  log "Allowing SSH from Google's IAP range only"
  "${GC[@]}" compute firewall-rules create "$SSH_ALLOW_RULE" \
    --network default --direction INGRESS --action ALLOW --priority 900 \
    --rules tcp:22 --source-ranges "$IAP_RANGE" --target-tags "$NETWORK_TAG"
fi
if ! exists compute firewall-rules describe "$SSH_DENY_RULE"; then
  log "Closing SSH to the internet"
  "${GC[@]}" compute firewall-rules create "$SSH_DENY_RULE" \
    --network default --direction INGRESS --action DENY --priority 1000 \
    --rules tcp:22 --source-ranges 0.0.0.0/0 --target-tags "$NETWORK_TAG"
fi

if ! exists compute instances describe "$VM" --zone "$ZONE"; then
  log "Creating the server ($MACHINE, Ubuntu 24.04, $DISK disk)"
  "${GC[@]}" compute instances create "$VM" \
    --zone "$ZONE" --machine-type "$MACHINE" \
    --image-family ubuntu-2404-lts-amd64 --image-project ubuntu-os-cloud \
    --boot-disk-size "$DISK" --boot-disk-type pd-balanced \
    --address "$IP" --tags "$NETWORK_TAG" ${SERVICE_ACCOUNT_OPTIONS[@]+"${SERVICE_ACCOUNT_OPTIONS[@]}"}
elif [[ "$("${GC[@]}" compute instances describe "$VM" --zone "$ZONE" --format='value(status)')" != RUNNING ]]; then
  log "Starting the stopped server"
  "${GC[@]}" compute instances start "$VM" --zone "$ZONE"
fi

log "Waiting for SSH (through IAP)"
for attempt in $(seq 1 30); do
  if "${SSH[@]}" "$VM" --zone "$ZONE" --command true >/dev/null 2>&1; then break; fi
  if [[ "$attempt" == 30 ]]; then
    echo "Cannot reach $VM over SSH" >&2
    exit 1
  fi
  sleep 10
done

DEVICE_CA_KMS_KEY=""
if [[ "$CA_KMS" == on ]]; then
  log "Device CA key in Cloud KMS"
  DEVICE_CA_KMS_KEY=$("$CA_SCRIPT" key | sed -n 's/^DEVICE_CA_KMS_KEY=//p' | tail -1)
  if [[ -z "$DEVICE_CA_KMS_KEY" ]]; then
    echo "Could not set up the device CA key in Cloud KMS" >&2
    exit 1
  fi
  echo "Key version: $DEVICE_CA_KMS_KEY"
fi

if [[ "$MANAGED_DATA" == on ]]; then
  log "Managed data: Cloud SQL, Cloud Storage, Secret Manager, firmware signing key"
  DB_TIER="${DB_TIER:-db-f1-micro}" "$DATA_SCRIPT"
fi

log "Copying the code (files tracked by git, plus new files that are not ignored)"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT
ARCHIVE="$WORK_DIR/dmp-demo.tgz"
REPO_ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
# Tracked files, plus new files git does not ignore, except any new file holding a private key
# (a local certificate or signing key must never reach the server by accident).
FILES="$WORK_DIR/files"
(
  cd "$REPO_ROOT"
  git ls-files -z --cached
  git ls-files -z --others --exclude-standard | while IFS= read -r -d '' file; do
    if grep -q 'PRIVATE KEY' "$file" 2>/dev/null; then
      echo "Not copying $file (it holds a private key and is not in git)" >&2
    else
      printf '%s\0' "$file"
    fi
  done
) >"$FILES"
(cd "$REPO_ROOT" && COPYFILE_DISABLE=1 tar --null -czf "$ARCHIVE" -T "$FILES")
"${SCP[@]}" "$ARCHIVE" "$VM:dmp-demo.tgz" --zone "$ZONE"

log "Running setup on the server"
# Unpack into a fresh folder so files deleted locally disappear on the server too. Secrets,
# data and signing keys live outside this folder and are kept.
# setup.sh runs detached on the server, writing to a log readable only by you, so a dropped IAP
# connection (they do drop during long builds) does not stop it half-way; this follows the log
# and reconnects until setup has finished.
"${SSH[@]}" "$VM" --zone "$ZONE" --command "
  set -e
  if [ -f dmp-setup.pid ] && [ ! -f dmp-setup.exit ] && kill -0 \$(cat dmp-setup.pid) 2>/dev/null; then
    echo 'setup.sh is already running' >&2
    exit 1
  fi
  rm -rf $REMOTE_DIR.new && mkdir $REMOTE_DIR.new
  tar -xzf dmp-demo.tgz -C $REMOTE_DIR.new --warning=no-unknown-keyword
  rm -rf $REMOTE_DIR && mv $REMOTE_DIR.new $REMOTE_DIR && rm dmp-demo.tgz
  rm -f dmp-setup.exit && (umask 077 && : > dmp-setup.log)
  DOMAIN='${DOMAIN:-}' DEVICE_CA_KMS_KEY='$DEVICE_CA_KMS_KEY' setsid nohup bash -c '
    echo \$\$ > dmp-setup.pid
    bash $REMOTE_DIR/deploy/gcp/setup.sh >> dmp-setup.log 2>&1
    echo \$? > dmp-setup.exit' </dev/null >/dev/null 2>&1 &
  sleep 1
"
SEEN=$(mktemp)
trap 'rm -f "$SEEN"' EXIT
while :; do
  from=$(($(wc -l <"$SEEN") + 1))
  "${SSH[@]}" "$VM" --zone "$ZONE" --command \
    "tail -n +$from --pid=\$(cat dmp-setup.pid) -f dmp-setup.log" 2>/dev/null | tee -a "$SEEN" || true
  status=$("${SSH[@]}" "$VM" --zone "$ZONE" --command "cat dmp-setup.exit 2>/dev/null || true" 2>/dev/null || true)
  if [[ -n "$status" ]]; then break; fi
  log "Connection to the server lost; setup goes on there, reconnecting"
  sleep 10
done
if [[ "$status" != 0 ]]; then
  echo "setup.sh failed (exit $status); its output is in ~/dmp-setup.log on the server" >&2
  exit 1
fi
