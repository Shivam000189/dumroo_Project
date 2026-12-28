# AI Log — Mini Clinical Data Platform

*Note: An AI coding agent (Antigravity) wrote the code and documentation under human direction and review.*

## Phase 1: Setup and Data Profile
- **What AI was used for:**
  - Setting up `README.md`, `NOTES.md`, `AI_LOG.md`, running `npm install`, and running `src/profile.ts` against the local dataset.
- **What AI got wrong / gaps found:**
  - Initial `README.md` was minimal before the problem PDF was shared; updated with Phase 1 build notes.
  - First recursive search on `D:\shivam` timed out traversing unrelated folders before finding `coherent-clinical-data-csv` inside the workspace.
- **What I changed or rejected:**
  - Kept all CSVs and `.duckdb` files gitignored; verified row counts match the PDF (`3,539`, `35,874`, `371,210`, `1,480,409`).

## Phase 2: Ingestion with Rejection Log
- **What AI was used for:**
  - Writing `src/db.ts` and `src/ingest.ts` with `rejected_rows` audit logging.
- **What AI got wrong / gaps found:**
  - None yet; structural checks verified on the full dataset.
- **What I changed or rejected:**
  - Avoided storing raw CSV row values in `rejected_rows` or printing them to stdout to prevent accidental PHI leakage.

## Phase 3: Normalization
- **What AI was used for:**
  - Writing `src/normalize.ts` for date standardization, generic drug name extraction, canonical lab units, deduplication, and unknown-patient checks.
- **What AI got wrong / gaps found:**
  - Initial inline PowerShell `tsx -e` check failed due to PowerShell quote escaping; skipped inline eval and ran the TypeScript module directly.
- **What I changed or rejected:**
  - Pinned HbA1c (`4548-4`) explicitly to `%` and enforced `STOP_DATE >= START_DATE` instead of silently keeping inverted medication intervals.

## Phase 4: Research Query
- **What AI was used for:**
  - Implementing `src/research.ts` with both a DuckDB SQL query and an independent TypeScript `Map`/`Set` verification.
- **What AI got wrong / gaps found:**
  - None; both implementations agreed (`66`) on the first run.
- **What I changed or rejected:**
  - Used exact calendar birthday comparison (`BIRTHDATE + INTERVAL 18 YEAR`) rather than year-subtraction.

## Phase 5: Privacy & Pseudonymization
- **What AI was used for:**
  - Implementing `src/privacy.ts` to build `private_*` tables with salted SHA-256 `patient_id` and automated forbidden-column verification.
- **What AI got wrong / gaps found:**
  - None; verified 3,539 unique `patient_id` values and 0 identifier/encounter columns.
- **What I changed or rejected:**
  - Configurable `PSEUDONYM_SALT` env var instead of hardcoding a secret key.

## Phase 6: Query API with Small-Count Refusal
- **What AI was used for:**
  - Building `src/server.ts` with Express aggregate endpoints, `< 10` refusal, and an accessible HTML console, then testing it in the browser.
- **What AI got wrong / gaps found:**
  - None; browser and accessibility checks (headings, labels, 44px tap targets, focus states, contrast) all passed.
- **What I changed or rejected:**
  - Kept the API strictly read-only aggregate counts (no record-level endpoints).

## Phase 7: Bad-Input Tests
- **What AI was used for:**
  - Writing `src/test-bad-inputs.ts` covering wrong unit, impossible date, unknown patient, and single-patient query refusal.
- **What AI got wrong / gaps found:**
  - Initial `npm test` failed on Windows with a DuckDB file-lock error (`Cannot open file ... used by another process`) because `openDb()` did not close `DuckDBConnection` and `DuckDBInstance` between sequential pipeline steps.
- **What I changed or rejected:**
  - Added `closeDb()` (`conn.closeSync(); instance.closeSync()`) in `src/db.ts` and `finally` blocks across all modules, then re-ran `npm test` until all 4 cases passed.

## Phase 8: Date Shifting & Differencing Guard
- **What AI was used for:**
  - Implementing per-patient date shifting in `src/privacy.ts`, session cohort differencing detection in `src/server.ts`, and a differencing test in `src/test-bad-inputs.ts`.
- **What AI got wrong / gaps found:**
  - `abs(hash(...)) % 361 - 180` threw a DuckDB `UINT64` underflow error when the modulo result was `< 180`.
- **What I changed or rejected:**
  - Cast `hash(...) % 361` to `INTEGER` before subtracting `180`, and re-ran `npm test` (5/5 passed) and `npm run privacy`.

## Phase 9: One-Command Pipeline & Fresh Run
- **What AI was used for:**
  - Writing `src/pipeline.ts` and updating `README.md` with setup and single-command run instructions.
- **What AI got wrong / gaps found:**
  - None; fresh run from deleted `clinical.duckdb` passed end-to-end.
- **What I changed or rejected:**
  - Added post-shift verification against `private_*` inside `src/pipeline.ts` so every run proves date shifting preserved the research answer.

## Phase 10: Write-Up & Demo Script
- **What AI was used for:**
  - Drafting `WRITEUP.md` and `DEMO_SCRIPT.md` from verified pipeline outputs and test runs.
- **What AI got wrong / gaps found:**
  - None.
- **What I changed or rejected:**
  - Kept the write-up strictly to observed behavior, verified counts (`66`), and documented limits.
