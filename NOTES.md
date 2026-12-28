# Build Notes — Mini Clinical Data Platform

## Phase 1: Setup and Data Profile
- **What:** `src/profile.ts` loads the 4 CSVs into in-memory DuckDB (`all_varchar=true`) and reports row counts, exact duplicates, blanks, date format shapes, HbA1c (`4548-4`) units, and unknown patients without printing patient values.
- **Verified Counts:** `patients` `3,539`, `conditions` `35,874`, `medications` `371,210`, `observations` `1,480,409` (`1,249` exact duplicates; `31,234` HbA1c rows in `%`; `0` unknown patients).

## Phase 2: Ingestion with Rejection Log
- **What:** `src/ingest.ts` + `src/db.ts` load all 4 CSVs with `_row_num`, validate required fields, and log rejected rows to `rejected_rows (phase, table_name, row_num, reason)` without storing raw PHI.

## Phase 3: Normalization
- **What:** `src/normalize.ts` standardizes dates to `YYYY-MM-DD`, simplifies `medications.DESCRIPTION` to `GENERIC_NAME` (`327,499` rows), deduplicates `1,249` exact repeats in `observations`, keeps `70` `medications` rows with valid `START` and `STOP < START` by setting `STOP_DATE = NULL` and `STOP_DATE_INVALID = TRUE` (`0` of those 70 are metformin; research answer is `66` with or without them), requires `%` for HbA1c (`4548-4`), normalizes `[iU]/L` -> `U/L` (`30` rows), and keeps other valid less-common units (`33914-3` `mL/min`: `14,640`; `10834-0` `g/dL`: `10`).

## Phase 4: Research Query (Two Independent Ways)
- **What:** `src/research.ts` computes the cohort count via DuckDB SQL on `clean_*` tables and via an independent streaming raw CSV reader (`node:fs` + `readline`) in TypeScript that shares no ingestion/cleaning code with the SQL path. Both return `66` (`Match: true`) on `coherent-clinical-data-csv` (0 difference because all metformin, diabetes, and `%` HbA1c rows in the dataset pass ingestion/normalization cleanly).

## Phase 5 & 8: Privacy, Key File & Date Shifting
- **What:** `src/privacy.ts` generates a random 32-byte hex salt into a gitignored `.key` file (`<dbPath>.key`) on first run and reuses it (unless `PSEUDONYM_SALT` is set). Uses it for both `patient_id` (`P_<16-hex>`) and per-patient `shift_days` (`[-180, +180]`), after computing `is_adult_at_first_metformin`. Drops all direct/indirect identifiers and `ENCOUNTER`/`PAYER`.

## Phase 6 & 8: Query API & Differencing Guard
- **What:** `src/server.ts` serves aggregate counts (`>= 10`) and an accessible HTML console on `/`. Refuses `< 10` cohorts with HTTP `403` without revealing the real count, and persists answered cohorts in `query_history` in DuckDB to block subset differencing (`< 10` patient difference) even across server restarts.

## Phase 7: Bad-Input & Privacy Tests
- **What:** `npm test` (`src/test-bad-inputs.ts`) runs 6 automated checks on synthetic temp CSVs: wrong HbA1c unit, impossible date, unknown patient, bad `STOP` with valid `START` (kept & flagged), small-cohort `403` without count leak, and differencing-guard `403` without count leak.

## Phase 9 & 10: One-Command Pipeline & Docs
- **What:** `src/pipeline.ts` (`npm run pipeline -- --data <folder> [--serve]`) runs all stages end-to-end and verifies post-shift `private_*` matches `66`. `WRITEUP.md` and `DEMO_SCRIPT.md` document the design, limits, and demo flow.

### Likely Interview Questions
1. **Why not hardcode a default salt?** — A hardcoded default in public source code lets anyone recompute the pseudonym hashes; generating a random `.key` file on first run keeps the salt out of git while preserving stability across runs.
2. **Why keep medications with `STOP < START` instead of dropping them?** — Their `START_DATE` is valid, so dropping them would silently erase real prescriptions; flagging `STOP_DATE_INVALID = TRUE` preserves the prescription while marking the stop date unreliable.
3. **What are the limits of your differencing guard?** — It persists across restarts in `query_history`, but only catches one cohort contained in another; it cannot catch 3+ query non-subset compositions or external-data linking.
