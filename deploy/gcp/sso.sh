#!/usr/bin/env bash
# Turns on "Sign in with Google" for the demo server. Run it from your laptop, in the repo, after
# creating the OAuth client (see "Single sign-on with Google" in deploy/gcp/README.md):
#
#   deploy/gcp/sso.sh
#
# It asks for the client ID, the client secret (not shown as you type) and who may sign in, sends
# them to the server over SSH input (never on a command line), then runs deploy.sh, which saves
# them in the server's secrets file and Secret Manager and restarts device-api.
#
# The answers can also come from the environment: OIDC_CLIENT_ID, OIDC_CLIENT_SECRET,
# OIDC_ROLE_MAPPING. OIDC_OFF=1 turns single sign-on off again.
set -euo pipefail

PROJECT="${PROJECT:-$(gcloud config get-value project 2>/dev/null)}"
ZONE="${ZONE:-us-central1-a}"
VM="${VM:-dmp-demo}"
INCOMING=/opt/dmp-demo/incoming.env
HERE="$(cd "$(dirname "$0")" && pwd)"
SSH=(gcloud --project "$PROJECT" compute ssh --tunnel-through-iap "$VM" --zone "$ZONE")

if [[ -z "$PROJECT" ]]; then
  echo "No project: run 'gcloud config set project <id>' or set PROJECT" >&2
  exit 1
fi

send() {
  "${SSH[@]}" --command "sudo install -d -m 700 /opt/dmp-demo && sudo sh -c 'umask 077; cat >> $INCOMING'" >/dev/null
}

if [[ "${OIDC_OFF:-}" == 1 ]]; then
  printf 'OIDC_ISSUER=\n' | send
  echo "Single sign-on will be off after the deployment."
  exec "$HERE/deploy.sh"
fi

site=$(gcloud --project "$PROJECT" compute addresses describe "$VM-ip" --region "${ZONE%-*}" \
  --format 'value(address)' 2>/dev/null | tr . -)
echo "Redirect URI to register on the OAuth client: https://${DOMAIN:-$site.sslip.io}/api/v1/auth/sso/callback"
echo

client_id="${OIDC_CLIENT_ID:-}"
if [[ -z "$client_id" ]]; then read -r -p "Client ID: " client_id; fi
if [[ "$client_id" != *.apps.googleusercontent.com ]]; then
  echo "A Google client ID ends in .apps.googleusercontent.com" >&2
  exit 1
fi

client_secret="${OIDC_CLIENT_SECRET:-}"
if [[ -z "$client_secret" ]]; then
  read -r -s -p "Client secret (not shown): " client_secret
  echo
fi
if [[ -z "$client_secret" ]]; then
  echo "The client secret is required" >&2
  exit 1
fi

mapping="${OIDC_ROLE_MAPPING:-}"
if [[ -z "$mapping" ]]; then
  echo
  echo "Who may sign in, and with which role: rules separated by ';', each <match>=<ROLE>,"
  echo "where <match> is email:<address>, domain:<domain> or *, and ROLE is ADMIN, OPERATOR or VIEWER."
  echo "Example: email:you@example.com=ADMIN;domain:example.com=VIEWER"
  read -r -p "Rules: " mapping
fi
rule='(email:[^=;[:space:]]+@[^=;[:space:]]+|domain:[^=;[:space:]@]+|group:[^=;[:space:]]+|\*)=(SUPER_ADMIN|ADMIN|OPERATOR|VIEWER)'
if ! [[ "$mapping" =~ ^$rule(\;$rule)*$ ]]; then
  echo "Rules not understood: $mapping" >&2
  exit 1
fi

printf 'OIDC_ISSUER=https://accounts.google.com\nOIDC_CLIENT_ID=%s\nOIDC_CLIENT_SECRET=%s\nOIDC_DISPLAY_NAME=Google\nOIDC_ROLE_MAPPING=%s\n' \
  "$client_id" "$client_secret" "$mapping" | send
unset client_secret OIDC_CLIENT_SECRET
echo "Settings sent; deploying so device-api picks them up."
exec "$HERE/deploy.sh"
