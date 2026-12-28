# Build Notes — Mini Clinical Data Platform

## Phase 1: Setup and Data Profile
- **What:** `src/profile.ts` loads the 4 CSVs into in-memory DuckDB (`all_varchar=true`) and reports row counts, exact duplicates, blanks, date format shapes, HbA1c (`4548-4`) units, and unknown patients without printing patient values.
- **Verified Counts:** `patients` `3,539`, `conditions` `35,874`, `medications` `371,210`, `observations` `1,480,409` (`1,249` exact duplicates; `31,234` HbA1c rows in `%`; `0` unknown patients).

## Phase 2: Ingestion with Rejection Log
- **What:** `src/ingest.ts` + `src/db.ts` load all 4 CSVs with `_row_num`, validate required fields, and log rejected rows to `rejected_rows (phase, table_name, row_num, reason)` without storing raw PHI.

## Phase 3: Normalization
- **What:** `src/normalize.ts` standardizes dates to `YYYY-MM-DD`, simplifies `medications.DESCRIPTION` to `GENERIC_NAME` (`327,499` rows), deduplicates `1,249` exact repeats in `observations`, and keeps `70` `medications` rows with valid `START` and `STOP < START` by setting `STOP_DATE = NULL` and `STOP_DATE_INVALID = TRUE` (`0` of those 70 are metformin; research answer is `66` with or without them).
- **One Unit per LOINC Code:** Prints multi-unit LOINC codes and value ranges (`10834-0`, `1742-6`, `1920-8`, `33914-3`, `6768-6`), requires `%` for HbA1c (`4548-4`), relabels Globulin (`10834-0`) `g/L` (`2..3.5`) to `g/dL` (`12,773` rows) with values unchanged (because `g/L` and `g/dL` share the same `2.0–4.0` range in the data), renames range-supported equivalent labels (`[iU]/L` -> `U/L` and `mL/min` -> `mL/min/{1.73_m2}`, `14,670` rows), quarantines any other mismatch (`invalid_unit`), and asserts 0 LOINC codes have `> 1` unit in `clean_observations`.

## Phase 4: Research Query (Two Independent Ways)
- **What:** `src/research.ts` computes the cohort count via DuckDB SQL on `clean_*` tables and via an independent streaming raw-CSV reader (`node:fs` + `readline`) sharing no cleaning code. Both return `66` (`Match: true`).

## Phase 5 & 8: Privacy, Key File & Date Shifting
- **What:** `src/privacy.ts` generates a random 32-byte hex salt into a gitignored `.key` file (`<dbPath>.key`) on first run and reuses it (unless `PSEUDONYM_SALT` is set). Uses it for both `patient_id` (`P_<16-hex>`) and per-patient `shift_days` (`[-180, +180]`), after computing `is_adult_at_first_metformin`. Removes direct identifiers (`Id`, `SSN`, `DRIVERS`, `PASSPORT`, names, `ADDRESS`, `ZIP`, `LAT`, `LON`, `BIRTHPLACE`) and `ENCOUNTER`/`PAYER`, while `gender`, `race`, `ethnicity`, `marital`, and shifted `birth_date`/`death_date` remain in `private_patients`.

## Phase 6 & 8: Query API, Receipt & Differencing Guard
- **What:** `src/server.ts` serves aggregate counts (`>= 10`), `GET /api/receipt`, `GET /api/rejected` (suppressing counts `< 10`), and an accessible HTML console on `/`. Refuses `< 10` cohorts with HTTP `403` without revealing the real count, and persists answered cohorts in `query_history` in DuckDB to block subset differencing (`< 10` patient difference) across server restarts.

## Phase 7: Bad-Input & Edge-Case Tests
- **What:** `npm test` runs `src/test-bad-inputs.ts` (6 checks: wrong HbA1c unit, Globulin `g/L -> g/dL` relabelling with unchanged values, impossible date, unknown patient, bad `STOP` kept & flagged, small-cohort `403` and `/api/rejected` without count leak, and differencing `403` across restart without count leak) and `src/test-edge-cases.ts` (full pipeline on a second synthetic folder with no metformin, duplicates, bad dates, blanks, age exactly 18, HbA1c exactly 5.7, HbA1c on same day as first metformin, and `< 10` receipt suppression).

### Likely Interview Questions
1. **Why not claim all indirect identifiers are removed?** — `gender`, `race`, `ethnicity`, `marital`, and shifted `birth_date`/`death_date` remain in `private_patients`, so privacy relies on pseudonymization + date shifting + the Query API's `>= 10` aggregation threshold and differencing guard.
2. **Why rename `[iU]/L` to `U/L` and `mL/min` to `mL/min/{1.73_m2}`?** — Both pairs are equivalent units and their observed value ranges in the dataset support equivalence (`6768-6`: `32.4..104.6` inside `20..140`; `33914-3`: `4..160.5` inside `1..161`; `1742-6`/`1920-8` `[iU]/L` rows are elevated ALT/AST >100).
3. **What are the limits of your differencing guard?** — It persists in `research.duckdb` (`query_history`) across restarts and blocks subset differences `< 10` as well as pairs where both non-shared parts are `1..9`, but it still lets through pairs where one non-shared part is `< 10` and the other is `>= 10`, 3+ query compositions, and external-data linking.
