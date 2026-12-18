#!/usr/bin/env bash
# Opens the private demo tools on the GCP server through an SSH tunnel. Keep it running while
# you use them; press Ctrl+C to close.
#
# Local ports differ from the server's so they do not clash with the stack on your laptop.
# Uses the same GCP_PROJECT / GCP_ZONE / VM_NAME settings as deploy.sh. SSH goes through IAP.
set -euo pipefail

PROJECT="${GCP_PROJECT:-$(gcloud config get-value project 2>/dev/null)}"
ZONE="${GCP_ZONE:-us-central1-a}"
VM="${VM_NAME:-dmp-demo}"

cat <<'EOF'
Open on this laptop:
  Grafana                http://localhost:13000
  Prometheus             http://localhost:19090
  Alertmanager           http://localhost:19093
  Jaeger                 http://localhost:26686
  Device control page    http://localhost:13010
Press Ctrl+C to close the tunnel.
EOF

exec gcloud --project "$PROJECT" compute ssh --tunnel-through-iap "$VM" --zone "$ZONE" -- -N \
  -L 13000:localhost:3000 \
  -L 19090:localhost:9090 \
  -L 19093:localhost:9093 \
  -L 26686:localhost:16686 \
  -L 13010:localhost:3010
