#!/bin/sh
# Starts Mosquitto with the service passwords and the device CA files.
#
# - Writes the password file from MQTT_*_PASSWORD (hashed by mosquitto_passwd), and copies the
#   access rules beside it, readable only by the broker.
# - Waits for device-api to publish the device CA, broker certificate and revocation list.
# - When device-api republishes the revocation list, reloads the broker (so revoked certificates
#   cannot connect again) and disconnects only the devices device-api names in disconnect.txt.
#   Every other device stays connected.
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
# Used only inside this container to disconnect revoked devices; a new password every start.
SESSION_ADMIN_PASSWORD=$(head -c 24 /dev/urandom | base64 | tr -d '/+=')
add_user session-admin "$SESSION_ADMIN_PASSWORD" SESSION_ADMIN_PASSWORD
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

# Disconnects a device's session: on the device listener the client ID is the device's serial
# number (use_username_as_clientid), and MQTT closes an existing session when another client
# connects with the same ID. This client connects with a clean session and publishes nothing it
# is allowed to, so it takes over nothing.
disconnect_device() {
  mosquitto_pub -h 127.0.0.1 -p 1883 -u session-admin -P "$SESSION_ADMIN_PASSWORD" \
    -i "$1" -t dmp/session-admin -n -q 0 >/dev/null 2>&1 || true
}

# Mosquitto becomes PID 1 below. When the revocation list changes, send it SIGHUP: it reloads the
# list, so revoked certificates cannot connect again. A reload does not close connections that
# are already open, so then disconnect the devices device-api listed in disconnect.txt
# ("<epoch milliseconds> <serial>" per line, written before the revocation list) since the last
# check. Connected devices that are not listed are not affected.
(
  last=$(md5sum "$CA_DIR/crl.pem" | cut -d' ' -f1)
  handled=$(($(date +%s) * 1000))
  while sleep "${MQTT_CRL_CHECK_SECONDS:-5}"; do
    current=$(md5sum "$CA_DIR/crl.pem" 2>/dev/null | cut -d' ' -f1)
    if [ -z "$current" ] || [ "$current" = "$last" ]; then
      continue
    fi
    last=$current
    echo "entrypoint: revocation list changed, reloading the broker"
    kill -HUP 1 || true
    sleep 1
    newest=$handled
    if [ -f "$CA_DIR/disconnect.txt" ]; then
      while read -r stamp serial; do
        case "$stamp" in '' | *[!0-9]*) continue ;; esac
        case "$serial" in '' | *[!A-Z0-9-]*) continue ;; esac
        [ "$stamp" -gt "$handled" ] || continue
        echo "entrypoint: disconnecting device $serial"
        disconnect_device "$serial"
        [ "$stamp" -gt "$newest" ] && newest=$stamp
      done <"$CA_DIR/disconnect.txt"
    fi
    handled=$newest
  done
) &

exec mosquitto -c /mosquitto/config/mosquitto.conf
