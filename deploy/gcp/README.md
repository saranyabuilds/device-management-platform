# Demo deployment on Google Cloud

Runs the whole platform on one Compute Engine server (e2-standard-2: 2 vCPUs, 8 GB memory) for
demos. It costs about $55 a month while running, which the $300 free-trial credit for new Google
Cloud accounts covers for the full 90 days. This setup is for demos, not production; see
"Not production-ready" below.

## What gets deployed

| Reachable from the internet               | Private (reach through the SSH tunnel) |
| ----------------------------------------- | -------------------------------------- |
| Admin portal and APIs on `https://<site>` | Grafana, Prometheus, Jaeger            |
| Firmware downloads on `https://s3.<site>` | Device simulator control page          |

- **Caddy** handles HTTPS (free Let's Encrypt certificates) and sends each `/api/v1/...` path to
  the service that owns it, like `apps/admin-portal/proxy.conf.json` does during development.
- **`<site>`** is `<server-ip>.sslip.io` by default (for example `34-56-78-90.sslip.io`), which
  resolves to the server's IP address, so no domain or DNS setup is needed.
- **The GCP firewall** opens only ports 80 and 443. MQTT, Postgres, Kafka and the observability
  tools are not reachable from outside.
- **Ten simulated devices** (SENSOR-HUB-X1, on v1.0.0) run on the server. Updates to v2.2.0 fail
  on purpose, to demo an automatic pause and rollback.

## First deployment

1. Create a Google Cloud account (new accounts get the $300 trial credit) and a project. Set a
   budget alert in **Billing → Budgets & alerts**, for example at $10.
2. Install the [gcloud CLI](https://cloud.google.com/sdk/docs/install), then:

   ```bash
   gcloud auth login
   gcloud config set project <your-project-id>
   ```

3. From the repository root:

   ```bash
   deploy/gcp/deploy.sh
   ```

   The first run takes about 20 minutes: it creates the server, installs Docker, builds the images
   and starts everything. At the end it prints the site address and the admin password.

To use your own domain instead of sslip.io, point its DNS at the static IP address first, then
run `DOMAIN=demo.example.com deploy/gcp/deploy.sh` (first deployment only).

## Day to day

| Task                                                     | Command                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deploy code changes                                      | `deploy/gcp/deploy.sh` (copies the code, rebuilds, restarts)                                                                                                                                                                                                              |
| Open Grafana, Prometheus, Jaeger and the device controls | `deploy/gcp/tunnel.sh`, then the URLs it prints                                                                                                                                                                                                                           |
| Stop the server to save credit                           | `gcloud compute instances stop dmp-demo --zone us-central1-a`                                                                                                                                                                                                             |
| Start it again                                           | `gcloud compute instances start dmp-demo --zone us-central1-a` (everything restarts by itself)                                                                                                                                                                            |
| See service status or logs                               | `gcloud compute ssh dmp-demo --zone us-central1-a`, then `sudo docker compose -f device-management-platform/deploy/gcp/compose.yaml --env-file /opt/dmp-demo/demo.env ps` (or `logs -f firmware-api`)                                                                     |
| Delete everything                                        | `gcloud compute instances delete dmp-demo --zone us-central1-a`, then delete the `dmp-demo-ip` address, the `dmp-demo-allow-web` firewall rule and the `dmp-demo-device-ca` service account, and destroy the `device-ca` KMS key's versions (key rings cannot be deleted) |

A stopped server costs only its disk (about $3 a month) and its reserved IP address (about $7 a
month while not attached to a running server).

## Secrets and signing keys

- `setup.sh` generates every password and secret on the first run and keeps them in
  `/opt/dmp-demo/demo.env` on the server (readable by root only). Later runs reuse them. The admin
  sign-in is `admin@example.com` with the password printed at the end of the deployment.
- firmware-api creates its signing key on first start and keeps it, and every rotated key, on the
  `dmp-demo_firmware_keys` volume. Uploaded firmware stays verifiable after restarts and
  redeployments. Back the keys up with the command `setup.sh` prints. Without them, no uploaded
  firmware can be verified.
- The device CA key is in Cloud KMS (key `device-ca` in key ring `dmp-demo`, HSM protection), set
  up by `device-ca-kms.sh`. The server runs as service account `dmp-demo-device-ca`, which may only
  sign with that key; the key cannot be copied out of KMS. A server that still had a CA key file
  from an earlier deployment has it imported into KMS once (devices keep their certificates), and
  the file is then deleted. `CA_KMS=off deploy/gcp/deploy.sh` keeps a key file on the server
  instead.

## Not production-ready

- Each service runs as one copy on one server, with no failover. The services can run as several
  copies (their state is in Postgres), but this deployment does not.
- MinIO uses the `bitnamilegacy/minio` image, which no longer receives updates. Production should
  use Cloud Storage.
- The firmware signing key is a file on the server; production should use Cloud KMS, like the
  device CA key.
