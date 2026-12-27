# Changelog

## 0.7.3 - 2026-12-27 - Fixes found by the first hosted deploy (Mumbai)
- **What:** `.env.example` no longer sets the storage/OCR paths (they override the Docker image and made every claim fail with EACCES); the core client adds `/core` to a bare host (a missing `/core` made every policy lookup fail, so every claim became a query); `GET /api/claims/:id/detail` now needs an officer token.
- **Why:** found by running real claims against the hosted server. Hosted check: M7-02 returned partial / INR 48,000 / daycare, M7-01 returned INR 20,000 / daycare. The detail endpoint returned full claim data to anyone holding the claim id.
- Public HTTPS: `deploy/Caddyfile.public` (Caddy gets a trusted Let's Encrypt certificate itself), selected with `CADDYFILE=` in `.env`; the proxy now also publishes port 80 for the certificate challenge. The default (`tls internal`) is unchanged for on-prem.
- Docs and repo hygiene: added `ARCHITECTURE.md`; README now has setup, test logins, feature status and an AI usage log, and no longer says "scaffolding"; `node_modules` is no longer tracked (it was committed by mistake early on; it stays in older history only).
- **Shipped:** 2026-12-27. No rules change; decided claims untouched.

## 0.7.2 - 2026-12-27 - Fixes found by CI
Fixed: (1) the server never started when launched as `node src/server/server.js` on Linux, so the Docker image would have started and exited without listening. The "run directly" check built a Windows-style file URL. (2) `duplicate_bill` could miss a duplicate when two claims were first seen in the same millisecond; first-seen order is now strictly increasing. Added a regression test that starts the real server process.

## 0.7.1 - 2026-12-27 - Amazon Bedrock (India) support for the AI features
Added: `LLM_FORMAT=bedrock` using the Bedrock Converse API with a Bedrock API key; shared model client for the clause reasoner and the chat. Residency guard: the endpoint must be `bedrock-runtime.ap-south-1` or `ap-south-2`, and model ids with a `global.`, `apac.`, `us.`, `eu.` (etc.) prefix are refused. Added `docs/AI_SETUP.md`. IAM/SigV4 signing is not implemented. Not verified against a real Bedrock endpoint.

## 0.7.0 - 2026-12-27 - Bonus: Hindi pages, officer chat, on-prem Compose
Added:
- **Hindi (printed) pages.** A page English OCR cannot classify is retried with the Hindi model. If it is mostly Devanagari it is kept (text stored, tab marked हिन्दी) and the claim goes to `query` with the reason "Hindi-language page(s) N were machine-read only". The internal flag `language_review` never appears in the hook's `fraud_flags`. Parsing of Hindi documents is NOT implemented: nothing is guessed from them. Handwriting is not supported (needs a vision model); no real Hindi or handwritten samples were available, so only a synthetic printed page was tested.
- **Officer chat on one claim.** Read-only. Search mode (no model) returns the matching passages with page links. AI mode needs the `LLM_*` settings plus `LLM_ALLOW_DOCUMENT_TEXT=1`; every citation must quote its source verbatim or the answer is replaced by a refusal; document text is treated as untrusted. Audit records the mode and citation count, not the question.
- **On-prem Docker Compose.** Loopback-only port, optional Caddy HTTPS profile, dropped capabilities, bounded logs, `scripts/backup.mjs` (tested), `docs/ONPREM.md`. CI now validates the Compose file.
Changed: OCR keeps per-page text with the claim (needed by the chat; same storage and residency as page images). English results unchanged: gold set field F1 0.99, decisions 100%, payables exact, error INR 0.
Not verified: Compose and Caddy have not been run; the chat has only been tested with a stub model.

## 0.6.1 - 2026-12-27 - CI
Added: GitHub Actions workflow (`.github/workflows/ci.yml`). On every push and pull request it runs the unit tests on Node 24, builds the Docker image, starts it with no officer tokens, and checks `/healthz`, a 401 from the workbench API, a non-root user and a healthy container. Not yet observed running on GitHub.

## 0.6.0 - 2026-12-27 - Advisory clause reasoning (M3)
Added: optional language-model explanation of each cited clause, shown to the officer as advisory. Off unless an India-region endpoint, host allow-list and region acknowledgement are configured. Sends only de-identified facts and policy wording; every quote must appear verbatim in the clause text or it is dropped; failures and timeouts change nothing. Runs after the claim is ready, so hook latency and results are unchanged. Tested with a stub model only: it has not been run against a real model.

## 0.5.0 - 2026-12-27 - Deployment hardening
Added: Dockerfile (Node 24, non-root, health check, OCR model baked in at build), docker-compose, `.env.example`, `docs/DEPLOY.md`, `docs/M1_PLAN.md`. `REQUIRE_OFFICER_TOKENS=1` makes the workbench fail closed when no tokens are set. Graceful SIGTERM shutdown. Fixed: OCR language data was never cached because the cache folder was not created, so a start without internet would fail. Node engine range corrected to >=22.13 (node:sqlite). Not verified: the Docker image has not been built or run.

## 0.4.0 - 2026-12-27 - Officer workbench (M5)
Added: persistent queue (SQLite), claim view with field-to-source-page links and policy clause text, approve/override with mandatory reason, officer-set network status with rules re-run, multi-file upload, turnaround/override metrics, restart recovery, officer token auth. Reason wording for the non-network co-pay clarified. The eval hook contract is unchanged.

## 0.3.0 - 2026-12-27 - Core push (M6) and audit trail
Added: idempotent `SubmitClaimDecision` outbox with revisioned RequestIds, retries, crash recovery, `GetClaimStatus` reconcile, officer-override push, hash-chained audit log. Off by default (`CORE_PUSH_ENABLED=1`). The eval hook contract is unchanged.

## 0.2.0 - 2026-12-27 - M7 change request (Starr Health policy year 2027)

Shipped 2026-12-27 (rules engine first pushed 2026-12-26; hook `claim_type`, evals and docs completed 2026-12-27).

Rules are now versioned by ADMISSION date (`src/rules/versions.js`). Admission on or after
2027-01-01 uses rules `2027`; earlier admissions keep rules `2026` unchanged, so claims already
in the queue are adjudicated exactly as before.

### Added (rules `2027` only)
- **Day-care claim type.** Detected when the discharge summary says "day care"/"day-care" or
  admission and discharge fall on the same date. Room-rent capping and proportionate deduction
  (4.1/4.2) are skipped; non-payables (5.1), waiting periods, cataract sub-limit and co-pay still apply.
  Claim type is shown in the decision reason (and `claim_type` in the test-hook result).
- **Non-network co-pay.** 15% when the hospital is outside the network (`network: false`), applied
  after all other deductions, added to any age co-pay, total capped at 30%.
  Example: Senior, non-network, INR 50,000 payable -> 20% + 15% = 35% -> capped 30% -> INR 35,000.

### Behaviour decisions (to confirm with client)
- Network status unknown (`null`): no co-pay applied, claim routed to `query`.
- "Day care" text with dates spanning 2+ days: routed to `query` (`daycare_date_conflict`).
- Pre-2027 admissions always report `claim_type: "inpatient"`.

### Why
Starr Health approved both changes for the new policy year.

### Rollout (claims already in the queue are not touched)
- The rules version is chosen from the claim's ADMISSION date, never the processing date, and the version is
  returned in the audit detail (`rulesVersion`). A claim admitted on or before 31 Dec 2026 is adjudicated
  exactly as before, whenever it is processed.
- Kill switch: `RULES_FORCE_VERSION=2026` makes every claim use the old rules (rollback without a deploy).
  Proven: with it on, 8/8 M7 cases reproduce the pre-change behaviour and the 20 gold claims are identical.
- The hook contract is unchanged except for the one new field `claim_type`.

### Tests and evals
- `npm test`: 22 unit tests, including the 31 Dec 2026 / 1 Jan 2027 cut-off.
- `npm run eval:m7`: 8 new end-to-end cases (rendered documents -> OCR -> live sandbox policy -> rules), before vs after.
  Results in README.
