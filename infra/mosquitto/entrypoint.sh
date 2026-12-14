#!/bin/sh
# Starts Mosquitto with the service passwords and the device CA files.
#
# - Writes the password file from MQTT_*_PASSWORD (hashed by mosquitto_passwd), and copies the
#   access rules beside it, readable only by the broker.
# - Waits for device-api to publish the device CA, broker certificate and revocation list.
# - Restarts the broker when device-api republishes the revocation list, so a revoked device is
#   disconnected and cannot reconnect. Needs a restart policy (restart: unless-stopped).
set -eu

CA_DIR=/mosquitto/ca
PASSWD=/mosquitto/generated/passwd

mkdir -p /mosquitto/generated
rm -f "$PASSWD"
touch "$PASSWD"
chmod 0600 "$PASSWD"
add_user() {
  if [ -z "$2" ]; then
    echo "entrypoint: $3 is not set; the $1 account cannot sign in" >&2
    exit 1
  fi
  mosquitto_passwd -b "$PASSWD" "$1" "$2"
}
add_user firmware-api "${MQTT_FIRMWARE_API_PASSWORD:-}" MQTT_FIRMWARE_API_PASSWORD
add_user telemetry-api "${MQTT_TELEMETRY_API_PASSWORD:-}" MQTT_TELEMETRY_API_PASSWORD
add_user exporter "${MQTT_EXPORTER_PASSWORD:-}" MQTT_EXPORTER_PASSWORD
add_user healthcheck "${MQTT_HEALTHCHECK_PASSWORD:-}" MQTT_HEALTHCHECK_PASSWORD
# Mosquitto wants its access-rule files readable only by itself (later versions insist).
cp /mosquitto/config/service.acl /mosquitto/config/device.acl /mosquitto/generated/
chmod 0600 /mosquitto/generated/service.acl /mosquitto/generated/device.acl
chown -R mosquitto:mosquitto /mosquitto/generated /mosquitto/data 2>/dev/null || true

for file in ca.crt broker.crt broker.key crl.pem; do
  while [ ! -s "$CA_DIR/$file" ]; do
    echo "entrypoint: waiting for device-api to publish $CA_DIR/$file"
    sleep 5
  done
done

# Mosquitto becomes PID 1 below. When the revocation list changes, stop it: the container's
# restart policy starts it again with the new list. A reload signal would only affect new
# connections, and a revoked device that is already connected would stay connected. Every client
# reconnects within seconds; a revoked device cannot.
(
  last=$(stat -c %Y "$CA_DIR/crl.pem")
  while sleep "${MQTT_CRL_CHECK_SECONDS:-15}"; do
    current=$(stat -c %Y "$CA_DIR/crl.pem" 2>/dev/null || echo "$last")
    if [ "$current" != "$last" ]; then
      echo "entrypoint: revocation list changed, restarting the broker to drop revoked devices"
      kill -TERM 1 || true
      exit 0
    fi
  done
) &

exec mosquitto -c /mosquitto/config/mosquitto.conf
