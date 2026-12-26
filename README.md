# Starr Claims Copilot

Claims adjudication copilot for Starr Health (India AI Open, FDE Scale).

Status: scaffolding. Data pack (claims, policies, gold set) is not committed; place it under `data/`.

## Rules engine
`src/rules/` is a deterministic engine (no LLM touches any rupee amount). Run `npm test` (Node >= 20, no dependencies).
Rules are versioned by admission date; see `CHANGELOG.md`.

## Ingestion + test hook
```
EVAL_HOOK_ENABLED=1 PORT=8080 node src/server/server.js
POST /api/eval/claims  {"claim_id","policy_number","files":[url,...],"network":true}  -> 202 {"status_url"}
GET  <status_url>      -> {"status":"queued|processing|ready|failed","result":{decision,payable_amount,fields,fraud_flags,claim_type}}
GET  /api/claims/<id>/detail   (workbench/audit: reason per line, clauses, evidence, page types, timings)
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
