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
