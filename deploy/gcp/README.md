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
- **The GCP firewall** opens only ports 80 and 443 to the internet. SSH is allowed only through
  Google's Identity-Aware Proxy (IAP), so every `gcloud compute ssh` goes through
  `--tunnel-through-iap` and needs a Google sign-in with access to the project. MQTT, Kafka and the
  observability tools are not reachable from outside.
- **Managed data**: the database is Cloud SQL for PostgreSQL (private IP only, daily backups and
  point-in-time recovery), firmware files are in a Cloud Storage bucket, the firmware signing key
  is in Cloud KMS and the secrets file is kept in Secret Manager. The services themselves stay on
  the server, in Docker Compose.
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

   The first run takes about 30 minutes: it creates the server and the managed services (Cloud SQL
   alone takes about 10 minutes), installs Docker, builds the images and starts everything. At the end it prints the site address and the admin password.

To use your own domain instead of sslip.io, point its DNS at the static IP address first, then
run `DOMAIN=demo.example.com deploy/gcp/deploy.sh` (first deployment only).

`MANAGED_DATA=off deploy/gcp/deploy.sh` keeps Postgres and MinIO in containers on the server
instead of Cloud SQL and Cloud Storage. `DB_TIER=db-g1-small` picks a larger Cloud SQL machine
(default `db-f1-micro`).

### Moving an earlier deployment to the managed services

A server deployed before the managed services is moved over by the next `deploy.sh` run, once:

- The database is copied into Cloud SQL (`pg_dump | pg_restore`) and the row count of every table
  is compared. The platform is stopped while it copies (a minute or two for demo data). The copy
  is refused if the Cloud SQL database already has tables.
- Firmware files are copied from MinIO into the bucket and the object counts are compared.
- firmware-api switches to the KMS signing key. Firmware signed with the old keys still verifies
  (their public keys are kept), and the old private key files are then deleted.
- The local Postgres and MinIO containers stop; their volumes are kept until you delete them.

## Single sign-on with Google

The portal can offer "Sign in with Google" next to the password form. Password sign-in keeps
working.

1. Open **Google Auth Platform** in the console
   (`https://console.cloud.google.com/auth/overview?project=<project>`) and click **Get started**:
   an app name, your support email, audience **Internal** for a Google Workspace organisation
   (only its accounts can sign in) or **External** otherwise, and a contact email. With
   External, the app stays in **Testing**: add everyone who should sign in under **Audience →
   Test users**. The platform asks only for `openid`, `email` and `profile`, which need no
   verification by Google.
2. **Clients → Create client**, type **Web application**, any name. Under **Authorised redirect
   URIs** add `https://<site>/api/v1/auth/sso/callback` (`deploy/gcp/sso.sh` prints the exact
   address). Create it and keep the dialog with the client ID and secret open.
3. From the repository root run:

   ```bash
   deploy/gcp/sso.sh
   ```

   It asks for the client ID, the client secret (not shown as you type) and the role rules, for
   example `email:you@gmail.com=ADMIN;email:colleague@gmail.com=VIEWER`. It sends them to the
   server over SSH input (never on a command line) and runs `deploy.sh`, which saves them in the
   secrets file and Secret Manager and restarts device-api. The login page then shows **Sign in
   with Google**.

To change the rules later, run `sso.sh` again; `OIDC_OFF=1 deploy/gcp/sso.sh` turns sign-in with
Google off. Password sign-in keeps working either way.

`OIDC_ROLE_MAPPING` decides who may sign in and with which roles: rules of the form
`<match>=<ROLE>`, separated by `;`, where the match is `email:<address>`, `domain:<domain>`,
`group:<name>` (from the token's `groups` claim; Google sends none) or `*`. Repeat a match to give
it several roles. A first sign-in creates the user with the roles of every matching rule; a user
no rule matches is refused. A user who already exists with the same verified email keeps their
roles, and an admin can change any user's roles later in **Users**.

## Day to day

| Task                                                     | Command                                                                                                                                                                                                                    |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deploy code changes                                      | `deploy/gcp/deploy.sh` (copies the code, rebuilds, restarts)                                                                                                                                                               |
| Open Grafana, Prometheus, Jaeger and the device controls | `deploy/gcp/tunnel.sh`, then the URLs it prints                                                                                                                                                                            |
| Stop the server and the database to save credit          | `deploy/gcp/power.sh stop`                                                                                                                                                                                                 |
| Start them again                                         | `deploy/gcp/power.sh start` (everything restarts by itself); `power.sh status` shows both                                                                                                                                  |
| See service status or logs                               | `gcloud compute ssh dmp-demo --zone us-central1-a --tunnel-through-iap`, then `sudo docker compose -f device-management-platform/deploy/gcp/compose.yaml --env-file /opt/dmp-demo/demo.env ps` (or `logs -f firmware-api`) |
| Delete everything                                        | See "Deleting everything" below                                                                                                                                                                                            |

A stopped server costs only its disk (about $3 a month) and its reserved IP address (about $7 a
month while not attached to a running server). `power.sh stop` also stops Cloud SQL (about $10 a
month while running), leaving only its storage to pay for; stopping just the server with
`gcloud compute instances stop` would leave the database running.

### Deleting everything

```bash
gcloud compute instances delete dmp-demo --zone us-central1-a
gcloud sql instances delete dmp-demo-db                  # also deletes its backups
gcloud storage rm --recursive gs://<project>-dmp-demo-firmware
gcloud secrets delete dmp-demo-env
gcloud compute addresses delete dmp-demo-ip --region us-central1
gcloud compute firewall-rules delete dmp-demo-allow-web dmp-demo-allow-iap-ssh dmp-demo-deny-ssh
gcloud iam service-accounts delete dmp-demo-device-ca@<project>.iam.gserviceaccount.com
gcloud iam service-accounts delete dmp-demo-firmware-store@<project>.iam.gserviceaccount.com
```

Then destroy the versions of the `device-ca` and `firmware-signing` KMS keys in key ring
`dmp-demo` (key rings and keys cannot be deleted; destroyed versions cost nothing), and delete the
custom role `dmpSigningKeyRotator` if you like.

## Secrets and signing keys

- `setup.sh` generates every password and secret on the first run and keeps them in
  `/opt/dmp-demo/demo.env` on the server (readable by root only). Later runs reuse them. A copy is
  kept in Secret Manager (secret `dmp-demo-env`, a new version whenever the file changes), and a
  new server restores the file from it. The admin
  sign-in is `admin@example.com` with the password printed at the end of the deployment.
- Firmware is signed with Cloud KMS key `firmware-signing` (key ring `dmp-demo`, HSM protection).
  Each rotation in the portal adds a key version; the newest signs, and every earlier version
  still verifies. The server's service account may sign with the key and add versions, not copy
  it out or destroy versions. Public keys of older, file-based keys stay on the
  `dmp-demo_firmware_keys` volume so their firmware still verifies.
- Firmware files are in bucket `<project>-dmp-demo-firmware`, reached through Cloud Storage's S3
  interface with an HMAC key of service account `dmp-demo-firmware-store`, which may use only that
  bucket.
- The Cloud SQL instance `dmp-demo-db` has no public IP address; the server reaches it over the
  project's network, with TLS required.
- The device CA key is in Cloud KMS (key `device-ca` in key ring `dmp-demo`, HSM protection), set
  up by `device-ca-kms.sh`. The server runs as service account `dmp-demo-device-ca`, which may only
  sign with that key; the key cannot be copied out of KMS. A server that still had a CA key file
  from an earlier deployment has it imported into KMS once (devices keep their certificates), and
  the file is then deleted. `CA_KMS=off deploy/gcp/deploy.sh` keeps a key file on the server
  instead.

## Not production-ready

- Each service runs as one copy on one server, with no failover. The services can run as several
  copies (their state is in Postgres), but this deployment does not. Kafka, Redis and the MQTT
  broker run on the server too, without replication.
- Cloud SQL is a single zone, shared-core instance, with no standby.
