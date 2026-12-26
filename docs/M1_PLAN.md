# M1: Discovery, architecture and rollout plan

Starr Health claims copilot. Pilot with 5 officers. Written 27 Dec 2026.

How to read this: **Measured** means I observed it in this project (the claims pack, the SOAP sandbox, the evals).
**Proposed** means a target or design I recommend and that Starr should confirm. **Unknown** means we need an answer from Starr.

---

## 1. Summary

Starr processes about 40,000 claims a month. Each claim is 10 to 40 pages that an officer reads and checks against policy rules, and turnaround is 4 days. The copilot reads the documents, applies the policy rules deterministically, flags fraud and quality problems, and gives the officer a decision with a reason on every line and a link from every extracted field to its source page. **The officer stays the decision-maker.** Nothing is paid or pushed to the core system without an officer action in the pilot.

Design choices that matter most:

1. **Money is computed by code, never by a language model.** Room-rent proportions, co-pay, sub-limits, waiting periods and non-payables are a versioned rules engine with unit tests. A language model, if used at all, only reads documents or explains clauses.
2. **Everything stays in India.** OCR runs locally (no document leaves the deployment). Any model we add later must be an India-region endpoint with zero retention (section 5).
3. **Policy changes are routine, not emergencies.** Rules are versioned by admission date, every change ships with before/after evals, and a one-line kill switch reverts to the old rules. The M7 change request was done this way (see `CHANGELOG.md`).
4. **Every decision is explainable and auditable**: clause citations, per-line reasons, and a tamper-evident log of every automated and human action.

---

## 2. Discovery

### 2.1 What we learned from the materials (measured)

| Area | Finding |
|---|---|
| Claim pack | 60 claims, 3 to 6 files each: scanned PDFs (a scan is one embedded image per page) and phone photos. File names say nothing about content. Document types seen: final bill, discharge summary, prescription (handwritten), member ID card, lab report. Bills and discharge summaries use fixed hospital templates. |
| Policies | Three plans, each with a short wording: Smart (room rent 1% of sum insured/day, 10% co-pay at 61+), Family (room rent INR 6,000/day, no co-pay), Senior (room rent INR 5,000/day, 20% co-pay). Shared rules: 30-day initial and 24-month specific waiting periods, a per-eye cataract sub-limit, non-payable items (clause 5.1). |
| Gold set | 20 claims with expected decision and payable. The rules reproduce all 20 payables exactly. One gold detail needed inference: per-line rounding of the proportionate deduction, and "approve" being used when the only deduction is small non-payables. |
| Fraud in the pack | Of the 60 claims, 11 are sent to `query`: 2 duplicate bills (a later claim reusing an earlier claim's bill), 5 name/age mismatches, 2 impossible dates, 2 bill totals that do not match their lines. The gold set covers only CLM001 to CLM020, so just 2 of these 11 (CLM008 and CLM016) have gold labels. The other 9 flags are my own review of the documents, not scored against ground truth. |
| Core system (SOAP sandbox) | Responses take 2 to 6 s (average policy lookup about 4.9 s). Sessions die after 5 min or 25 calls. A repeated `RequestId` returns the **first** result even if the payload changed, so a changed decision needs a new `RequestId`. The core keeps the **last** submission per claim, so retries must be ordered. An unknown claim returns `PENDING`, not an error. Bad input is `INVALID_REQUEST`. |

### 2.2 What we do not know yet (to settle in week 0)

1. **Starr's network hospital list.** The 2027 non-network co-pay needs it. Until supplied, an unknown hospital sends the claim to an officer.
2. **Annexure II (the day-care procedure list).** The wordings refer to it but it is not in the pack. Today day-care is detected by the rule in the change request (discharge summary says "day care", or same admission and discharge date).
3. **How officers work today:** claims per officer per day, how they pick the next claim, what a "query" means in practice (who it goes back to and how long it takes), and which of the 40,000 are simple.
4. **Real document variety.** The 60 claims come from a handful of templates. Real hospitals will have many more layouts, stamps, skew and handwriting. This is the largest technical unknown (see risks).
5. **Overpayment and underpayment history,** so we can value errors in rupees, not just count them.
6. **Rule ambiguities to confirm:** what counts as "approve" when only small non-payables are deducted (we use up to 5% of the bill); whether cataract is one eye per claim; how sum-insured use across a policy year is tracked (we cap at the sum insured but do not yet read prior payments); ICU detection beyond the bill's room line.

### 2.3 Discovery activities (week 0, about 5 working days)

- Shadow 5 officers for half a day each: record the steps, the tools, the time per claim and the points where they stop and ask someone.
- Pull a random sample of about 200 closed claims, stratified by plan, claim type and outcome, with the final officer decision and payable. This becomes the **baseline** and the first realistic test set.
- Interview the fraud/investigation lead on the patterns they actually catch.
- Agree the data-sharing route with Starr's security team (section 5).
- Confirm decision authority limits (who may approve what amount) so the workbench roles match.

---

## 3. Architecture

### 3.1 Components

```mermaid
flowchart LR
  U[Officer / upload / hook] -->|files| Q[Async queue + retries]
  Q --> P[Page split]
  P --> O[Local OCR + image variants]
  O --> C[Page classifier<br/>bill/discharge/Rx/ID/lab/other]
  C --> X[Field parsers]
  X --> R{Bill reconciles?}
  R -- no --> O
  R -- yes --> F[Fraud and quality signals]
  S[(Core SOAP: GetPolicy)] --> F
  F --> E[Rules engine v2026 / v2027<br/>deterministic]
  E --> W[Officer workbench<br/>queue, source pages, override]
  W --> A[(Audit log, hash-chained)]
  W --> B[Decision outbox<br/>idempotent push]
  B --> S2[(Core SOAP: SubmitClaimDecision / GetClaimStatus)]
  B --> RC[Reconcile]
  RC --> W
```

| Stage | What it does | Status (27 Dec 2026) |
|---|---|---|
| Ingestion (M2) | Multi-file upload, split PDFs to pages, OCR with several image-preprocessing variants, classify each page, parse fields and line items. Async queue, 3 attempts with backoff, per-job progress. Crash recovery re-queues unfinished claims. | Built |
| Rules (M3) | Versioned by admission date. Proportionate room-rent deduction, non-payables, waiting periods, cataract sub-limit, age and non-network co-pay with a 30% cap, day-care type. Every line carries a reason and clause. | Built. Clauses are cited with the real wording. Optional advisory model explanations are built but off by default and tested only with a stub model. |
| Fraud and quality (M4) | Duplicate bills across claims (later submission is flagged), impossible dates, total vs lines, name/age vs core record and across documents. | Built. No image-forensics (pixel edits) and no cross-claim provider analytics. |
| Workbench (M5) | Queue, claim view with source-page links, approve, override with mandatory reason, set network status, upload, metrics. | Built. Field links open the page, not a highlighted box. |
| Core adapter (M6) | Session handling and refresh, retries on busy/timeouts, idempotent revisioned `RequestId`, ordered per claim, reconcile against `GetClaimStatus`. | Built and tested against the sandbox. Off by default. |
| Audit and evals (G1, G2) | Hash-chained audit trail; reproducible evals (field F1, payable error, decision accuracy, latency per step). | Built. Cost per claim is configurable (OCR is local, so no per-claim API fee). |

### 3.2 Why deterministic rules plus a document reader

A payable amount must be explainable line by line to an officer, a customer and the regulator, and it must be identical on a re-run. That rules out letting a model compute it. Models are good at *reading messy documents*, so that is where one would be added, behind the same rules engine.

### 3.3 Measured quality (synthetic pack; not a promise for real documents)

| Evaluation | Result |
|---|---|
| 20 gold claims, end to end through the hook from raw scans | Field F1 **0.99**, decision accuracy **100%**, exact payable **100%** (mean error INR 0) |
| The one missed field | CLM016 discharge date: the gold value is the pre-tamper date; both documents print the tampered one |
| 8 M7 cases (day-care, non-network, both, cut-off) | **8/8** after the change; 1/8 before it |

### 3.4 Capacity (estimate; to be load-tested)

40,000 claims a month is about 1,330 a day, or roughly one a minute averaged over 24 hours. Measured on a laptop with 2 workers: about 30 to 80 s per claim end to end, of which about 5 s is the core system and most of the rest is OCR. Four to eight worker processes on two modest servers would therefore cover the average with headroom; **peak-day behaviour needs a proper load test in the pilot environment.**

### 3.5 Roles and access

Officer, senior officer (override above a limit, resolve core mismatches), investigator (fraud queue), admin. Today there are officer tokens only; roles beyond that are planned (section 6).

---

## 4. Rollout: 5-officer pilot

### 4.1 Principles

- **Officer decides. No auto-pay.** The copilot proposes; core pushes happen only when an officer approves or overrides.
- **Shadow first, then assist.** Prove it on past claims before any live claim sees it.
- **Always reversible.** Kill switch for rules (`RULES_FORCE_VERSION`), push switch off by default, every action logged.

### 4.2 Phases (proposed, about 6 weeks)

| Phase | Weeks | What happens | Exit gate |
|---|---|---|---|
| 0. Discovery and setup | 0 to 1 | Section 2.3. Deploy in Starr's India environment. Load the network list. Connect to the core sandbox. | Baseline measured; security sign-off; network list loaded |
| 1. Offline shadow | 1 to 2 | Run about 200 to 500 closed claims through the copilot. Compare to the officer's real decision and payable. Nobody sees the output. | Meets the accuracy gates below on non-flagged claims; fraud flags reviewed by the investigator |
| 2. Live shadow | 2 to 3 | Real incoming claims are processed in parallel. The 5 officers work as usual but see the copilot's answer *after* they decide, so we measure agreement without bias. | Same gates on live data; no processing failures above target |
| 3. Assisted | 3 to 5 | The 5 officers use the workbench: they see the proposal first and approve or override. Start with claims the copilot rates clean (no flags, all fields found), then widen. Matched control: other officers on similar claims keep working as today. | Success metrics met against the control |
| 4. Review and decision | 6 | Pilot report with numbers, officer feedback and an expansion recommendation. | Go / extend / stop |

### 4.3 People

- **5 pilot officers:** a mix of experienced and newer, covering all three plans and the main claim types. They get 2 hours of training plus a daily 15-minute feedback slot.
- **Starr:** a business owner (claims head), a rules owner who approves policy changes, an investigator, a security contact, and an IT contact for the core system.
- **Us:** a delivery lead and an engineer on call during pilot hours.

### 4.4 Handling scope changes mid-week

The client will change scope mid-week (the M7 request is an example). The routine is:

1. Write the change as a rules version with an effective date (by admission date, never processing date).
2. Add unit tests, including the effective-date boundary.
3. Run the end-to-end before/after evals; the old behaviour must reproduce exactly with the kill switch on.
4. Run it in shadow on the queue, then switch on. Claims already in the queue keep the rules they were admitted under.
5. Record it in `CHANGELOG.md` with the reason and date.

---

## 5. Data residency and security

### 5.1 Approach

| Concern | Design |
|---|---|
| Where documents are processed | OCR, parsing, rules and storage all run inside Starr's chosen India-region environment (a cloud region in India or Starr's own data centre). The OCR engine runs locally in the service: **no document or extracted text is sent to an outside service today.** |
| Adding a vision or language model later | Only through an **India-region endpoint** from a provider that offers in-country processing, under a contract that gives **zero retention and no training on Starr data**. Starr's legal and security teams must approve the provider and region before any real claim is sent (to be confirmed). Until then synthetic and approved test data only. |
| Core system | The existing SOAP service is called over TLS from inside the same environment. Credentials live in a secrets manager, never in the repository. |
| Data at rest | Encrypted disks and database. Backups stay in the same India region. Page images and extracted fields are the sensitive assets. |
| Access | Officer accounts with per-officer tokens today (to be replaced by Starr's single sign-on), least-privilege roles, and the audit actor always taken from the authenticated identity, never from a client-supplied name. |
| Logs | Application logs must not contain document text or full names. The audit log stores decisions, amounts, reasons and ids. |
| Retention and deletion | Retention periods set by Starr (regulatory minimums apply). Uploaded files and page images have an explicit delete path; to be built with the retention schedule. |
| Privacy law | Claims data is personal and health data under India's Digital Personal Data Protection Act, 2023. Starr is the data fiduciary and we act as its processor; the exact obligations (consent basis, breach notice, cross-border limits) are for Starr's counsel to confirm. |
| Testing | All development used the synthetic pack. No real patient data has been used. |

### 5.2 What is not done yet

Encryption at rest and secrets management depend on the hosting choice. Single sign-on, role separation, retention and deletion jobs, and a penetration test are pilot-readiness tasks, not built.

---

## 6. Success metrics and gates (proposed)

Baselines come from the week-0 measurements. The targets below are my proposals to agree with Starr, not results.

### 6.1 Speed

| Metric | Baseline | Pilot target | Where it is measured |
|---|---|---|---|
| Turnaround, claim received to decision | 4 days (Starr) | At or below 2 days for pilot claims | Workbench metrics (end to end) |
| Time from upload to a reviewable proposal | n/a | Under 5 minutes at the 90th percentile | Workbench metrics (ingestion) |
| Officer handling time per claim | Measure in week 0 | At least 40% lower on clean claims | **Not instrumented yet:** current "review" time includes waiting in the queue. Add an open/close timer per claim. |

### 6.2 Quality

| Metric | Gate |
|---|---|
| Decision agreement with the officer's final decision, on claims with no flags | 95% or more |
| Exact payable match on those claims | 95% or more |
| Mean absolute payable error | Report in INR; target to be agreed from the overpayment history |
| Field extraction F1 on real documents | 0.95 or more; below that, add a second reader for low-confidence pages |
| Fraud: precision and recall of `query` flags against the investigator's findings | Agree after phase 1; false flags must be low enough that investigators keep trusting the queue |

### 6.3 Trust and safety

| Metric | Why it matters |
|---|---|
| **Override rate** with reasons | Too low can mean rubber-stamping; too high means the copilot is not useful. Review a random sample of approvals each week. |
| Officer satisfaction (short weekly survey) | Adoption is the real risk. |
| Zero payments made on a wrong decision that the copilot could have caught | Hard safety gate |
| 100% of automated and human actions present in the audit log, and the chain verifies | Compliance |
| Processing failures | Under 1% of claims need manual re-submission |

### 6.4 Expansion gate

Expand beyond 5 officers only if the quality gates hold on live data, the safety gate is clean, and the officers prefer working with it.

---

## 7. Risks and mitigations

| # | Risk | Likelihood / impact | Mitigation |
|---|---|---|---|
| 1 | **Real documents differ from the 60-claim templates** (new layouts, stamps, skew, bad photos, handwriting). All my accuracy numbers come from this pack. | High / High | Offline shadow on real closed claims in week 1 before any officer sees it. Low-confidence or unreconciled pages go to `query`. Add an India-region vision model as a *second reader* for those pages, with the rules engine unchanged. Keep a regression set of every failure. |
| 2 | OCR misreads a figure and a wrong amount is proposed | Medium / High | Bills must reconcile (lines sum to the printed total) or are re-read with other image settings; a genuine mismatch becomes a flag. The officer sees the source page next to every field. |
| 3 | False fraud flags erode trust, or a real fraud is missed | Medium / High | Flags show evidence. Identity flags are raised only if no OCR variant agrees with the core record. Measure precision and recall in phase 1. The four signals do not cover pixel-level edits or provider-level patterns; the investigator stays in the loop. |
| 4 | **Automation bias**: officers click approve without checking | Medium / High | Mandatory reason on override, risk-first queue, weekly random audit of approvals, override-rate monitoring. Queries cannot be approved as-is. |
| 5 | Policy or scope changes mid-week break claims already in the queue | High / Medium | Rules versioned by admission date, change process in 4.4, kill switch, before/after evals. |
| 6 | Core system is slow or flaky (2 to 6 s responses, 5 min sessions) | High / Medium | Session refresh, retries with backoff, idempotent revisioned `RequestId`, ordered pushes, reconcile. Failure ends in a visible state, not a lost decision. |
| 7 | Data leaves India or leaks | Low / Very high | Section 5: local OCR, India-region endpoints only, zero retention, no document text in logs. |
| 8 | Regulatory scrutiny of automated decisions (IRDAI) | Medium / High | Officer decides; every line has a reason and clause; full audit trail; no auto-pay in the pilot. Confirm the position with Starr's compliance team. |
| 9 | Rule gaps and ambiguities (section 2.2) produce wrong amounts for some claims | Medium / Medium | Confirm the open items in week 0; ambiguous cases route to `query` rather than guessing. |
| 10 | Capacity at month-end peaks | Medium / Medium | Load-test in the pilot environment; queue absorbs bursts; add worker processes. |
| 11 | Single points of failure (one server, one database file) | Medium / Medium | Move to a managed database and at least two workers before pilot; backups in-region. |

---

## 8. Open items for Starr (decisions needed)

1. Supply the network hospital list and the Annexure II day-care procedure list.
2. Confirm: unknown network status goes to `query`; "day care" text on a multi-day stay goes to `query`; pre-2027 admissions are always "inpatient".
3. Confirm the "approve" tolerance (currently small non-payables up to 5% of the bill still count as approve).
4. Choose hosting (India cloud region or own data centre) and the approved providers, if any, for a second-reader model.
5. Name the pilot officers, the business owner and the rules owner, and agree the baselines in 2.3.

---

## 9. Status against the brief

| Item | State |
|---|---|
| M1 plan | This document |
| M2 ingestion | Built, measured on the pack (limits in risk 1) |
| M3 adjudication | Deterministic rules, citations and per-line reasons built; optional advisory model explanations built (off by default, not yet run against a real model) |
| M4 fraud and quality | Four signals built |
| M5 workbench | Built; field-level highlight boxes, roles and a resolve screen for core mismatches are not |
| M6 core integration | Built and tested live in the sandbox |
| M7 change request | Shipped with changelog, tests and before/after evals |
| G1 evals | Built (field F1, payable error, decision accuracy, latency per step; cost per claim configurable) |
| G2 audit trail | Built (hash-chained) |
