#!/usr/bin/env bash
# Stops or starts the demo server and its Cloud SQL database together, so that a stopped demo
# costs only its disks, IP address and storage. Run it from your laptop:
#
#   deploy/gcp/power.sh stop     # server first, then the database
#   deploy/gcp/power.sh start    # database first, then the server (everything restarts by itself)
#   deploy/gcp/power.sh status
set -euo pipefail

PROJECT="${PROJECT:-$(gcloud config get-value project 2>/dev/null)}"
ZONE="${ZONE:-us-central1-a}"
VM="${VM:-dmp-demo}"
DB="$VM-db"
GC=(gcloud --project "$PROJECT" --quiet)

has_db() { "${GC[@]}" sql instances describe "$DB" >/dev/null 2>&1; }

status() {
  echo "Server:   $("${GC[@]}" compute instances describe "$VM" --zone "$ZONE" --format 'value(status)')"
  if has_db; then
    echo "Database: $("${GC[@]}" sql instances describe "$DB" --format 'value(state,settings.activationPolicy)')"
  fi
}

case "${1:-}" in
  stop)
    "${GC[@]}" compute instances stop "$VM" --zone "$ZONE"
    if has_db; then "${GC[@]}" sql instances patch "$DB" --activation-policy NEVER; fi
    status
    ;;
  start)
    if has_db; then "${GC[@]}" sql instances patch "$DB" --activation-policy ALWAYS; fi
    "${GC[@]}" compute instances start "$VM" --zone "$ZONE"
    status
    ;;
  status) status ;;
  *)
    echo "Usage: $0 stop|start|status" >&2
    exit 2
    ;;
esac
