# Deployment

Status of this document: the image is built and started by CI on every push (health check, 401 without a token, non-root user), and the steps below were followed on a live host in Mumbai (AWS Lightsail, ap-south-1) on 2026-12-27. Real claims were run through the hook on that host. Two mistakes found there are fixed in 0.7.3: storage paths in `.env.example` overriding the image, and a `CORE_URL` without `/core`.

## What you are deploying

One Node 24 process that serves the test hook, the officer workbench and the queue worker, with state in one folder (`/app/data`): SQLite database, audit log, decision outbox, page images, OCR cache. OCR runs inside the container; the only outbound calls at run time are (a) downloading the claim files from the URLs the hook receives and (b) the core SOAP service.

**Run exactly one instance.** The queue and SQLite file are local to the process, so a second instance would not share work or state. Scale up (more CPU, higher `WORKERS`), not out. Roughly one worker per core; 2 vCPU and 4 GB RAM is a sensible start.

## Data residency

Claim data must stay in India. Host the container and its volume in an India region (for example AWS ap-south-1 Mumbai, Azure Central India, GCP asia-south1), keep backups in the same region, and send logs only to an in-country destination. The application logs ids and decisions, not document text.

## Build and run

```
docker build -t starr-claims-copilot .
cp .env.example .env        # fill in; never commit .env
docker run --env-file .env -p 8080:8080 -v claims-data:/app/data starr-claims-copilot
# or: docker compose up --build
```

The build downloads the public English OCR model once and fails if it is missing, so the running container needs no internet for OCR.

## Settings that matter

| Setting | Hosted value |
|---|---|
| `REQUIRE_OFFICER_TOKENS` | `1` (the image sets it). With no `OFFICER_TOKENS` the workbench API refuses everyone, rather than running open. |
| `OFFICER_TOKENS` | `name:token` pairs, long random tokens, one per officer. |
| `EVAL_HOOK_ENABLED` | `1` only on the instance the hidden tests call. |
| `CORE_URL`, `CORE_USER`, `CORE_PASSWORD` | Set as secrets in the host's secret store, not in the image or repo. |
| `CORE_PUSH_ENABLED` | Leave off until an officer-approved push is wanted. |
| `LLM_*` (see `.env.example`) | Leave unset unless Starr has approved an India-region, zero-retention model endpoint. Then set the endpoint, its hostname in `LLM_ALLOWED_HOSTS`, `LLM_REGION_ACK=in`, key and model. Only de-identified facts and policy wording are sent; failures are ignored. |
| `LLM_ALLOW_DOCUMENT_TEXT=1` | Additionally required for AI answers in the officer chat, because it sends the claim's document text (names included) to the model. Leave unset to keep chat in search mode. |
| `RULES_FORCE_VERSION=2026` | Emergency switch back to the old rules. |
| Volume at `/app/data` | Persistent and backed up. Losing it loses decisions, the audit log and unsent pushes. |

Put the service behind HTTPS (the host's load balancer or a reverse proxy). The app speaks plain HTTP on 8080.

## First deploy checks

1. `curl https://<host>/healthz` returns `{"ok":true,...}`.
2. Unauthenticated `curl https://<host>/api/wb/queue` returns 401.
3. Hook smoke test (needs `EVAL_HOOK_ENABLED=1` and a reachable file URL):
   ```
   curl -X POST https://<host>/api/eval/claims -H "Content-Type: application/json" \
     -d '{"claim_id":"SMOKE-1","policy_number":"<a sandbox policy>","files":["<url>"],"network":true}'
   ```
   then poll the returned `status_url` until `status` is `ready` and check `result`.
4. `docker stop` then start again: a claim that was queued at stop time is re-queued automatically.
5. Container logs show no `ENOSPC` or OCR download errors.

## Not covered

No autoscaling or high availability (see "one instance"), no managed database, no single sign-on, no TLS termination, no log shipping. These belong in the pilot-readiness work described in `docs/M1_PLAN.md`.
