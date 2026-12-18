#!/usr/bin/env bash
# Lets only device-api and firmware-api reach the GCE metadata server (169.254.169.254) from
# the platform's containers; DNS and NTP on the same address stay open to all. The metadata
# server hands out the server's service account token, which may sign with the KMS keys;
# without this, any container (Kafka, Grafana, the simulator, a compromised image) could ask
# for it.
#
# Docker passes container traffic through the DOCKER-USER chain, which it never changes. The
# addresses are fixed in compose.yaml; other containers get addresses from 172.30.0.128/25.
# Processes on the server itself are not affected. setup.sh installs this as the systemd unit
# dmp-metadata-guard, which runs again whenever Docker starts.
set -euo pipefail

CHAIN=DMP-METADATA
ALLOWED=(172.30.0.10 172.30.0.11)
METADATA=169.254.169.254/32

iptables -N "$CHAIN" 2>/dev/null || iptables -F "$CHAIN"
# The same address is the server's DNS resolver and time server; build containers and the
# default bridge network query it directly, so DNS and NTP stay open to everyone.
iptables -A "$CHAIN" -p udp --dport 53 -j RETURN
iptables -A "$CHAIN" -p tcp --dport 53 -j RETURN
iptables -A "$CHAIN" -p udp --dport 123 -j RETURN
for address in "${ALLOWED[@]}"; do
  iptables -A "$CHAIN" -s "$address/32" -j RETURN
done
iptables -A "$CHAIN" -j REJECT --reject-with icmp-port-unreachable

# Docker creates DOCKER-USER when it starts; this unit runs after it.
if ! iptables -C DOCKER-USER -d "$METADATA" -j "$CHAIN" 2>/dev/null; then
  iptables -I DOCKER-USER -d "$METADATA" -j "$CHAIN"
fi
echo "metadata server: reachable from ${ALLOWED[*]} only (DNS and NTP open to all)"
