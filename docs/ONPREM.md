# On-premises install (Docker Compose)

For a server inside Starr's own data centre. Everything runs on one machine and claim data never leaves it: OCR is local, and the only outbound traffic is to the core SOAP service and to the file URLs the test hook is given. The optional AI features (clause explanations, chat with a model) are off unless you configure an approved India-region endpoint.

**Status:** the Compose app service has run on a live host (AWS Mumbai) and answered real claims. The `tls` profile with Caddy's own CA (`tls internal`) has not been run. The public-certificate mode below is what the hosted instance uses. The backup script was run and its output checked. Work through "First start checks" below on the real server.

## Requirements
- Linux server with Docker Engine 24+ and the Compose plugin. 2 vCPU and 4 GB RAM minimum; about one CPU per `WORKERS`.
- Disk: about 1 GB for the image plus room for claims (page images are roughly 100 to 300 KB each).
- Outbound access to the core service host. The first `docker build` also needs internet once (base image, npm packages, OCR language models); after that the running container needs none for OCR.

## Install
```
git clone <repo> && cd starr-claims-copilot
cp .env.example .env        # set OFFICER_TOKENS (long random token per officer), CORE_URL/USER/PASSWORD, PUBLIC_HOST
docker compose --profile tls up -d --build
```
Without `--profile tls` the app listens on `127.0.0.1:8080` only. Put your own reverse proxy in front, or set `BIND=0.0.0.0` behind a firewall that limits who can reach it.

`REQUIRE_OFFICER_TOKENS=1` is set in the image: with no `OFFICER_TOKENS` the workbench API refuses everyone.

## HTTPS for officers
The `tls` profile runs Caddy with its own certificate authority. Officers' browsers will warn until the root certificate is trusted:
1. Copy the root certificate out: `docker compose cp proxy:/data/caddy/pki/authorities/local/root.crt ./starr-root.crt`
2. Install it as a trusted root on officers' machines (IT's usual method).

**Public host (trusted certificate, no browser warning).** If the machine is reachable from the internet, set `PUBLIC_HOST` to a name that points at it (a free one: `3-108-159-88.sslip.io` for IP 3.108.159.88), set `CADDYFILE=./deploy/Caddyfile.public` in `.env`, open ports 80 and 443, and run `docker compose --profile tls up -d`. Caddy then obtains and renews a Let's Encrypt certificate itself. Once HTTPS works, set `BIND=127.0.0.1` and close port 8080 so only HTTPS is exposed.

To use Starr's own certificates instead, mount them into the proxy and replace `tls internal` in `deploy/Caddyfile` with `tls /certs/your.crt /certs/your.key`.

## First start checks
1. `docker compose ps` shows `copilot` as healthy.
2. `curl -k https://<PUBLIC_HOST>/healthz` returns `{"ok":true,...}` (use `http://127.0.0.1:8080/healthz` without the proxy).
3. `curl -k https://<PUBLIC_HOST>/api/wb/queue` returns 401 without a token.
4. Open `https://<PUBLIC_HOST>/workbench`, upload one test claim, and check it reaches the queue.
5. `docker compose restart copilot` while a claim is processing: it is re-queued on start.

## Backups and restore
All state is in the `claims-data` volume. Take a backup (consistent while running) with:
```
docker compose exec copilot node scripts/backup.mjs
```
It writes `backup-YYYYMMDD-HHMMSS` under `/app/data/backups` (database, audit log, outbox, history, page images) and keeps the newest 14 (`BACKUP_KEEP`). **That folder is inside the same volume**, so also copy it off the machine on a schedule: `docker compose cp copilot:/app/data/backups ./offsite`. A backup that exists only on the server it protects is not a backup.

Restore: stop the stack, copy the chosen `claims.db`, `audit.jsonl`, `outbox.json`, `history.json` and `pages/` back into the volume, start again. Restoring the audit log restores its hash chain; do not edit it.

## Upgrades
`git pull && docker compose up -d --build`. The database changes are additive, so existing claims and decisions are kept. Take a backup first.

## Hardening already applied
Non-root user, all Linux capabilities dropped, `no-new-privileges`, memory limit, rotated logs, loopback-only port, workbench closed unless tokens are set. Not applied: a read-only root filesystem (not tested without Docker), network egress filtering (do this at the firewall: allow only the core host), single sign-on, and encryption at rest (use an encrypted disk for the Docker volume path).

## Not covered
One instance only (the queue and SQLite file are local to the process), no high availability, and no log shipping.
