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
