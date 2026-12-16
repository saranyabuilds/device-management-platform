#!/bin/sh
# Starts Alertmanager with the chat webhook from ALERT_WEBHOOK_URL, or without notifications.
set -eu
if [ -n "${ALERT_WEBHOOK_URL:-}" ]; then
  umask 077
  printf '%s' "$ALERT_WEBHOOK_URL" > /tmp/alert-webhook-url
  config=/etc/alertmanager/alertmanager.yml
else
  echo "entrypoint: ALERT_WEBHOOK_URL is not set; alerts will not be sent anywhere"
  config=/etc/alertmanager/alertmanager-silent.yml
fi
exec /bin/alertmanager --config.file="$config" --storage.path=/alertmanager "$@"
