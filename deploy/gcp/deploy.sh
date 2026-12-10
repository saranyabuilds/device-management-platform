#!/usr/bin/env bash
# Deploys the demo platform to one Google Cloud server. Run it from your laptop, in the repo:
#
#   deploy/gcp/deploy.sh
#
# The first run creates a static IP address, a firewall rule and the server, then copies the
# code and runs setup.sh there. Later runs only copy the code and restart what changed.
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
NETWORK_TAG="$VM-web"
REMOTE_DIR="device-management-platform"

if [[ -z "$PROJECT" ]]; then
  echo "No GCP project selected. Run: gcloud config set project <project-id>" >&2
  exit 1
fi

GC=(gcloud --project "$PROJECT" --quiet)
log() { printf '\n==> %s\n' "$*"; }
exists() { "${GC[@]}" "$@" >/dev/null 2>&1; }

log "Project $PROJECT, server $VM in $ZONE"
"${GC[@]}" services enable compute.googleapis.com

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

if ! exists compute instances describe "$VM" --zone "$ZONE"; then
  log "Creating the server ($MACHINE, Ubuntu 24.04, $DISK disk)"
  "${GC[@]}" compute instances create "$VM" \
    --zone "$ZONE" --machine-type "$MACHINE" \
    --image-family ubuntu-2404-lts-amd64 --image-project ubuntu-os-cloud \
    --boot-disk-size "$DISK" --boot-disk-type pd-balanced \
    --address "$IP" --tags "$NETWORK_TAG"
elif [[ "$("${GC[@]}" compute instances describe "$VM" --zone "$ZONE" --format='value(status)')" != RUNNING ]]; then
  log "Starting the stopped server"
  "${GC[@]}" compute instances start "$VM" --zone "$ZONE"
fi

log "Waiting for SSH"
for attempt in $(seq 1 30); do
  if "${GC[@]}" compute ssh "$VM" --zone "$ZONE" --command true >/dev/null 2>&1; then break; fi
  if [[ "$attempt" == 30 ]]; then
    echo "Cannot reach $VM over SSH" >&2
    exit 1
  fi
  sleep 10
done

log "Copying the code (files tracked by git, plus new files that are not ignored)"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT
ARCHIVE="$WORK_DIR/dmp-demo.tgz"
REPO_ROOT="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
(cd "$REPO_ROOT" && git ls-files -z --cached --others --exclude-standard |
  COPYFILE_DISABLE=1 tar --null -czf "$ARCHIVE" -T -)
"${GC[@]}" compute scp "$ARCHIVE" "$VM:dmp-demo.tgz" --zone "$ZONE"

log "Running setup on the server"
# Unpack into a fresh folder so files deleted locally disappear on the server too. Secrets,
# data and signing keys live outside this folder and are kept.
"${GC[@]}" compute ssh "$VM" --zone "$ZONE" --command "
  set -e
  rm -rf $REMOTE_DIR.new && mkdir $REMOTE_DIR.new
  tar -xzf dmp-demo.tgz -C $REMOTE_DIR.new --warning=no-unknown-keyword
  rm -rf $REMOTE_DIR && mv $REMOTE_DIR.new $REMOTE_DIR && rm dmp-demo.tgz
  DOMAIN='${DOMAIN:-}' bash $REMOTE_DIR/deploy/gcp/setup.sh
"
