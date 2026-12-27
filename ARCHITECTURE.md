# Architecture

One Node 24 service (plus an optional TLS proxy) that turns claim files into a decision an officer can check and push to the core system.
Everything runs in India: storage, OCR and logs are local to the host; the optional model endpoint must be an India-region one.

## Flow

```mermaid
flowchart LR
  subgraph In[Intake]
    H[Test hook<br/>POST /api/eval/claims] --> Q
    U[Workbench upload] --> Q
  end
  Q[(Async queue<br/>3 attempts, backoff,<br/>re-queued after a restart)] --> D[Download + split PDFs<br/>into page images]
  D --> O[Local OCR<br/>tesseract.js eng, hin on demand]
  O --> C[Classify pages<br/>bill / discharge / Rx / id / lab / other]
  C --> P[Parse fields<br/>total = sum of line items]
  P --> G[Core GetPolicy<br/>SOAP, re-login, retry]
  G --> F[Fraud signals<br/>4 flags + internal review flags]
  F --> R[Rules engine<br/>versioned by admission date]
  R --> S[(SQLite<br/>claims, actions)]
  S --> W[Officer workbench<br/>queue, sources, override, chat, metrics]
  W -->|approve / override + reason| X[Decision outbox<br/>idempotent RequestId]
  X -->|SubmitClaimDecision| K[(Core system)]
  K -->|GetClaimStatus| X
  W --> A[(Audit log<br/>hash-chained JSONL)]
  R -.advisory only.-> L[Optional model<br/>clause explanation]
```

## What decides what

| Decision | Made by | Why |
|---|---|---|
| Every rupee amount, caps, co-pay, sub-limits, waiting periods | Code in `src/rules/` | Same input gives the same output; testable; explainable to an auditor |
| Rules version (v1 / v2), claim type (inpatient / daycare) | Code, from the admission date and the discharge text | The change request M7 defines it exactly; a missing date is `query` |
| Final decision (`approve` / `partial` / `reject` / `query`) | Code | Any unresolved question (unknown network, missing date, Hindi page, conflicting day-care text) forces `query` |
| Fraud flags | Code in `src/fraud/` | Four fixed flags; fraud flags win over a waiting-period reject |
| Reading the documents | Local OCR, then rule-based parsing | Data never leaves the host; no per-claim fee |
| Explaining a clause in plain words, answering an officer's question | Optional model, **advisory only** | Off by default. Its quotes must appear verbatim in the policy or claim text or they are dropped. It never changes a number |

## Data model

SQLite (`data/claims.db`, `node:sqlite`) plus three append-only or replayable files, all under `/app/data` in Docker.

**`claims`**: one row per submitted claim (`id` is the internal job id; `claim_id` is the client's).
`status` (queued, processing, ready, failed) and `attempts`; `input` (urls or uploads); `network` and `network_source` (hospital, officer or request);
the machine result (`decision`, `payable`, `claim_type`, `rules_version`, `flags`, `fields`, `result`) and `detail` (per-line reasons, cited clauses, evidence, page types and which page each field came from);
the officer's review (`review_state`, `final_decision`, `final_payable`, `final_reason`, `reviewed_by`, `reviewed_at`).
The machine result is never overwritten by an officer action; the final values live beside it.

**`actions`**: every officer action (approve, override, set network, push) with the officer, before and after values, and the reason.

**`audit.jsonl`**: hash-chained log (`verifyAudit` detects any edit or deletion). The actor always comes from the bearer token, never from a client-supplied name. Chat questions are logged by length, not text.

**`outbox.json`**: decisions waiting for, or confirmed by, the core. `RequestId = <claim>-r<revision>-<hash>`; one revision in flight per claim; state is saved before each send so a crash replays the same id.

**`history.json`**: bills seen so far, used by `duplicate_bill` (only the later submission is flagged).

Migrations are additive. Decided claims are never recalculated when rules change; each row keeps the `rules_version` it was decided under.

## Core adapter

The core answers in 2 to 6 seconds and its sessions expire. The client re-logs in on `SESSION_EXPIRED`, backs off on `SYSTEM_BUSY`, and refreshes before the 5-minute and 25-call limits.
The core keeps only the last submission per claim and returns the first result for a repeated `RequestId`, so a changed decision gets a new revision and a new id; an identical one is a no-op.
A reconcile loop reads `GetClaimStatus` and records confirmed, mismatch (someone else wrote), or a lost write that is replayed.
Pushing is off unless `CORE_PUSH_ENABLED=1`.

## Deployment

The Docker image (non-root, OCR models baked in at build, health check on `/healthz`) runs as a single instance with one volume for `/app/data`.
`docker-compose.yml` adds optional Caddy for HTTPS. CI builds the image, starts it and checks health, the 401 on the workbench and the non-root user on every push.

## Trade-offs we made

- **Local OCR instead of a vision model.** Keeps claim data on the host and costs nothing per claim, and the output is the same every time. The price is weaker accuracy on bad scans and handwriting. We re-read bills that do not reconcile with other image preprocessing, and we send what we cannot read confidently to an officer.
- **Printed Hindi is detected and sent to an officer, not parsed.** OCR garbled names and digits in our test. Handwriting is not supported.
- **Query over guess.** Unknown network status, missing admission date, conflicting day-care evidence and unread Hindi pages all become `query`. This costs officer time but never invents a payable amount.
- **One process, one SQLite file, an in-process queue.** Simple to run on-prem and easy to back up (`scripts/backup.mjs`). It does not scale past one machine; the next step is Postgres and a real queue. Claims in flight at a crash are re-queued on start.
- **`node:sqlite` is experimental in Node 24.** It avoids a native dependency. The engine needs Node 22.13 or newer.
- **Field links open the source page, not a highlighted box.** Word positions are not stored yet.
- **Rules are code, not data.** Changing a rule needs a release, which is slower than editing a table but gives tests, a changelog and a version per decision. The kill switch `RULES_FORCE_VERSION=2026` applies the old rules to everything.
- **Not done:** role split or four-eyes approval, a resolve screen for core mismatches, the hospital network list and Annexure II (Starr has not supplied them), SigV4 for Bedrock (API key only).
