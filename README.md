# Starr Claims Copilot

Claims adjudication copilot for Starr Health (India AI Open, FDE Scale). Reads claim files, applies the policy rules in code, flags fraud signals, gives officers a workbench to check, override and push decisions to the core system. Design and trade-offs: [ARCHITECTURE.md](ARCHITECTURE.md). Rollout plan: [docs/M1_PLAN.md](docs/M1_PLAN.md).

## Setup
Needs Node 22.13 or newer (tested on 24), or Docker.

```
npm ci
npm test                       # 61 tests
cp .env.example .env           # variable names only; fill in what you need
EVAL_HOOK_ENABLED=1 OFFICER_TOKENS=demo:change-me-local node src/server/server.js
# workbench: http://localhost:8080/workbench   (log in with the token above)
```

With Docker: `cp .env.example .env`, edit it, then `docker compose up -d --build` (details in `docs/ONPREM.md` and `docs/DEPLOY.md`).
Leave the storage-path lines in `.env` commented out under Docker; the image sets them.
The claims pack itself is not committed. Point evals at it with `DATA_DIR=<pack folder>`.

## Test logins
There are no built-in accounts. Officer logins are bearer tokens you define in `OFFICER_TOKENS="name:token,name:token"`; the audit log records the name that belongs to the token.
With `REQUIRE_OFFICER_TOKENS=1` (the Docker default) and no tokens set, nobody can use the workbench API.
Credentials for the hosted instance are given with the submission, not in this repository.
The SOAP core sandbox login (`sandbox` / `starr-sandbox`) is the public one from the brief and is only read by the server from `CORE_USER` and `CORE_PASSWORD`.

## Feature status
| Feature | Status | Evidence |
|---|---|---|
| Ingestion, OCR, field extraction | Working | Gold set of 20: field F1 0.99, one miss (CLM016's tampered discharge date) |
| Test hook `/api/eval/claims` with `claim_type` | Working, also on the hosted instance | Hook tests; real claims run against the hosted server |
| Rules engine, v1 and v2 (change request M7) | Working | Gold: decision accuracy 100%, payable exact 100%. M7 cases: 1/8 before, 8/8 after |
| Fraud signals (4) | Working | Unit tests and the gold set; only the planted cases we have labels for were checked |
| Officer workbench: queue, sources, approve, override with reason, network, metrics, upload | Working | Workbench tests and a browser check |
| Audit log (hash-chained) | Working | Tamper test |
| SOAP core adapter: re-login, retries, idempotency, reconcile | Working | Unit tests and a live check against the sandbox |
| Docker image and Compose install | Working | CI builds and starts the image on every push; Compose runs the hosted instance |
| Printed Hindi pages | Detected and sent to an officer (`query`), not parsed | OCR check on a synthetic page |
| Handwritten Hindi | **Not supported** | Untested |
| Officer chat, search mode | Working | Tests and a check on a real claim |
| Officer chat, AI mode and AI clause explanations | **Optional, off by default**, never used for amounts | Tested with a stub model only, not a live one |
| Field links highlight the exact box | **Not done**: links open the source page | |
| HTTPS front (Caddy, `tls` profile) | Written, **not run** | |

## AI usage log
- **Building this project:** the code, tests, evals and docs were written with Claude Code (Claude Sonnet 5.5) working in this repository, directed and reviewed by the developer, who ran the deployment. Claims about what works rest on tests and runs recorded here and in `CHANGELOG.md`, not on the assistant's say-so.
- **In the running service:** no language model is called by default. OCR is local (tesseract.js). Every amount, rule and decision is plain code.
- **Optional model use:** clause explanations and AI chat answers only run if an operator sets `LLM_*`, acknowledges India-region processing and allows the host. They are advisory, send no names, dates or ids, and drop any quote not found verbatim in the source text. See `docs/AI_SETUP.md`.
- **Not claimed:** no live model call has been verified, so AI mode is not listed as working.

## Rules engine
`src/rules/` is a deterministic engine (no LLM touches any rupee amount). Run `npm test`.
Rules are versioned by admission date; see `CHANGELOG.md`.

## Ingestion + test hook
```
EVAL_HOOK_ENABLED=1 PORT=8080 node src/server/server.js
POST /api/eval/claims  {"claim_id","policy_number","files":[url,...],"network":true}  -> 202 {"status_url"}
GET  <status_url>      -> {"status":"queued|processing|ready|failed","result":{decision,payable_amount,fields,fraud_flags,claim_type}}
GET  /api/claims/<id>/detail   (officer token required: reason per line, clauses, evidence, page types, timings)
```
Without `EVAL_HOOK_ENABLED=1` the hook returns 404.

Pipeline: download -> split PDFs into page images -> local OCR (tesseract.js, nothing leaves the machine) ->
classify page (bill/discharge/prescription/ID/lab/other) -> parse fields -> core `GetPolicy` (SOAP, session
re-login, retry on SYSTEM_BUSY) -> fraud signals -> deterministic rules engine. Jobs run on an async queue with
per-job progress and 3 attempts with backoff. Bills that do not reconcile are re-read with other image
preprocessing variants; identity flags are only raised if no OCR variant agrees with the core record.

## Evals
```
DATA_DIR=<claims pack folder> node evals/run_gold.mjs --out evals/results/gold_before_m7.json
DATA_DIR=<claims pack folder> node evals/run_all.mjs      # all 60, sequential, prints flags
```
Gold set (20 claims) through the real HTTP hook: field F1 0.99, decision accuracy 100%, payable exact 100%
(MAE INR 0). The one missed field is CLM016's discharge date: gold holds the pre-tamper date, both documents
print the tampered one.

## M7 evals: before vs after (8 new cases)
Cases are committed. `npm run eval:m7` pushes each case through the real
hook (synthetic 2027 bill + discharge summary + member ID rendered as images -> OCR -> live sandbox policy -> rules)
twice: **before** = `RULES_FORCE_VERSION=2026` (M7 off), **after** = date-versioned rules. Expected values are
hand-computed (see `evals/m7/gen_cases.mjs`), not taken from the engine. Regenerate documents with `node evals/m7/gen_cases.mjs`.

| Case | Scenario | Before (old rules) | After (M7) | Expected |
|---|---|---|---|---|
| M7-01 | Day-care dialysis, same date, Smart | partial 17,500, inpatient | partial 20,000, daycare | 20,000 daycare |
| M7-02 | Day-care by text, crosses midnight, Senior | partial 48,000, inpatient | partial 48,000, daycare | 48,000 daycare |
| M7-03 | Non-network only, Smart | approve 50,000 | partial 42,500 | 42,500 (15%) |
| M7-04 | Brief example: Senior + non-network | partial 40,000 | partial 35,000 | 35,000 (20+15 capped 30) |
| M7-05 | Both: day-care cataract + non-network, Senior | partial 24,000, inpatient | partial 21,000, daycare | 21,000 |
| M7-06 | Admitted 31 Dec 2026, same-day, non-network | approve 25,000 | approve 25,000, inpatient | unchanged (old rules) |
| M7-07 | Admitted 1 Jan 2027, same-day, non-network | approve 25,000 | partial 21,250, daycare | 21,250 |
| M7-08 | Network status unknown | approve 50,000 | query 50,000 (no co-pay) | query, officer sets it |

| Metric | Before | After |
|---|---|---|
| Cases matching the M7 requirements (decision, payable, claim_type) | 1/8 | **8/8** |
| Total absolute payable error vs requirements | INR 21,750 | **INR 0** |
| claim_type correct | 4/8 | **8/8** |
| Before-mode reproduces the pre-change behaviour (rollback safe) | 8/8 | n/a |
| Original 20 gold claims (all 2026 admissions) | field F1 0.99, decisions 100%, payable exact 100% | **identical** |

Limits: these documents are clean synthetic renders (slight rotation only), so they test the rules and the
OCR-to-rules path, not OCR robustness; that is covered by the 60-claim pack run. M7-08 is a workbench case
(the hook always sends a boolean).

## Core integration (M6): pushing decisions to the SOAP core
Off by default because it writes to the core: `CORE_PUSH_ENABLED=1` (add `ADMIN_TOKEN=...` to require
`Authorization: Bearer ...`; `CORE_AUTOPUSH=1` pushes every adjudicated claim automatically, otherwise an officer/operator triggers it).
```
POST /api/claims/<job id or claim id>/push   body optional: {decision,payableAmount,remarks,actor,force}   (officer override)
GET  /api/claims/<id>/core                   outbox state + all revisions
POST /api/claims/<id>/core                   reconcile one claim against GetClaimStatus
POST /api/core/reconcile                     sweep all (also runs every RECONCILE_INTERVAL_S, default 60)
```
How it stays correct (behaviours measured on the sandbox, see `src/core/outbox.js`):
- **Idempotency.** Every submit carries a RequestId; the client refuses to send without one. The core returns the
  *first* result for a repeated RequestId even when the payload differs, so a changed decision always gets a new
  RequestId (`<claim>-r<revision>-<content hash>`); an identical decision creates no new revision.
- **Last write wins at the core**, so there is one revision in flight per claim, in order, and an unsent older revision is
  marked *superseded* and never sent.
- **Retries.** SYSTEM_BUSY, timeouts, 5xx and SESSION_EXPIRED (re-login, proactive refresh before 5 min / 25 calls) are
  retried with backoff on the same RequestId, so a reply lost after the core committed cannot create a duplicate.
  INVALID_REQUEST is permanent and never retried; invalid input is rejected locally (400) before any call.
- **Crash safety.** The outbox is a JSON file replaced atomically and written *before* each send; after a restart a
  half-sent revision is replayed with the same RequestId.
- **Reconcile.** `GetClaimStatus` is compared with the newest revision: *confirmed*, *mismatch* (core holds something else: left for a
  human, never overwritten), or *unconfirmed* (3 misses -> replay the same RequestId).
- **Audit.** `data/audit.jsonl` is append-only and hash-chained (`verifyAudit`), recording adjudications, pushes, retries, reconciles and the acting user.

Tests: `npm test` (32, fake core modelling the above, incl. response-lost-after-commit and crash replay).
Live check: `DATA_DIR=<pack> node evals/e2e_core.mjs` (10 checks against the sandbox with `SMOKE-` claim ids, all passing).

## Officer workbench (M5)
```
EVAL_HOOK_ENABLED=1 OFFICER_TOKENS="asha:tok1,ravi:tok2" PORT=8080 node src/server/server.js     # open http://localhost:8080/workbench
```
- **Queue.** Claims needing review first, risky ones (query / fraud flags) before routine ones, oldest first. Filter by review state, system decision, flag, free-text search. Auto-refreshes.
- **Claim view.** Decision, payable and reason; every extracted field has a "page N ↗" link that opens the source page image beside it (patient, dates, diagnosis, total billed, insured); each bill line with its payable amount and reason; fraud flags with evidence; the cited policy clauses with the actual wording (including the 2027 change-request clauses); history of officer actions, audit events and core push state.
- **Approve / override.** Approve accepts the system decision (not allowed for a `query`: the officer must pick a decision). Override needs a reason of at least 10 characters, a valid decision, a whole-rupee amount that is not above the billed total or the sum insured, and a REJECT must be 0. The system's own decision is never overwritten: both are kept, with before/after, officer name and reason, in SQLite and in the hash-chained audit log. An optional "push to core" tick sends it through the idempotent outbox.
- **Network status (M7).** Taken from the hospital list (`config/network_hospitals.json`, to be supplied by Starr) or from the request. When unknown, the claim is a `query` and the officer sets it in one click; the rules re-run without re-OCR, the change is logged, and the claim returns to the queue.
- **New claim.** Multi-file upload (scanned PDFs and photos) with progress, policy number and network choice.
- **Metrics.** Awaiting review, processing, override rate, turnaround p50/p90 for ingestion, officer review and end-to-end (against today's 4-day baseline), decisions, flags, claim types, average latency per step, recent overrides with reasons, cost per claim (`COST_PER_CLAIM_INR`; OCR is local so there is no per-claim API fee).
- **Persistence & recovery.** SQLite (`data/claims.db`, `node:sqlite`, experimental in Node 24); page images in `data/pages`; claims that were queued or processing when the server stopped are re-queued on start.
- **Auth.** `OFFICER_TOKENS` maps bearer tokens to officer names and the audit actor always comes from the token, never from a client-supplied name. Without it the server runs in a clearly labelled dev mode.

Known limits: field links open the right *page*, not a highlighted box on it; there is no 4-eyes approval or role split yet; the mismatch state from core reconciliation is surfaced in the claim history but has no dedicated resolve screen.

## Deployment
See `docs/DEPLOY.md` (Docker, settings, first-deploy checks, India data residency) and `.env.example`. CI builds and starts the image on every push, and the first-deploy checks in that document were run against a live host in Mumbai (AWS ap-south-1).

## Clause explanations (optional)
With `LLM_*` set (see `.env.example`), each claim also gets short AI-written explanations of the cited clauses, shown as advisory in the workbench. Money, decisions and flags never depend on it. Safeguards: off by default; requires an explicit India-region acknowledgement and host allow-list; sends no names, dates or ids; drops any quote not found verbatim in the clause; ignores failures. Verified with unit tests against a stub model only.

## Bonus features
- **Hindi pages:** printed Devanagari pages are detected and read, then routed to an officer (`query`) rather than parsed. Handwriting is not supported. See CHANGELOG 0.7.0 for limits.
- **Officer chat:** "Ask about this claim" in the claim view. Answers only from that claim's documents and decision record, with page citations; cannot change anything. Search mode works with no model; AI mode needs an approved India-region endpoint (`LLM_*`, `LLM_ALLOW_DOCUMENT_TEXT=1`).
- **On-prem:** `docker compose up -d --build`; see `docs/ONPREM.md`.

To enable the AI features with an in-country India model, see `docs/AI_SETUP.md`.
