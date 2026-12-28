# Build Notes — Mini Clinical Data Platform

## Phase 1: Setup and Data Profile
- **What we built:**
  - `package.json` with `@duckdb/node-api`, `tsx`, and `typescript`.
  - `.gitignore` excluding `node_modules/`, `*.csv`, `*.zip`, `coherent-clinical-data-csv/`, `*.duckdb`, `*.key`, and `.env` so no patient data or local DB files ever enter git.
  - `src/profile.ts` — loads all 4 CSVs (`patients.csv`, `conditions.csv`, `medications.csv`, `observations.csv`) into an in-memory DuckDB instance and reports row counts, exact duplicate counts, blank counts per column, date/timestamp format shapes, HbA1c (`4548-4`) units, and unknown-patient counts.
- **Why DuckDB:** Handles ~1.9M total rows across the 4 CSVs quickly in-process with no separate database server.
- **Why load all columns as text (`all_varchar=true`):** Prevents silent type coercion or dropped malformed values before we inspect the real data shapes.
- **Privacy:** Prints only aggregate counts, column names, and masked format shapes (digits replaced with `9`)—never patient values or IDs.
- **Verified Profile Results (matches PDF row counts):**
  - `patients.csv`: 3,539 rows, 0 exact duplicates (`BIRTHDATE` & `DEATHDATE` in `YYYY-MM-DD`).
  - `conditions.csv`: 35,874 rows, 0 exact duplicates (`START` & `STOP` in `YYYY-MM-DD`, 22,007 blank `STOP`).
  - `medications.csv`: 371,210 rows, 0 exact duplicates (`START` & `STOP` in `YYYY-MM-DDTHH:MM:SSZ`, 11,819 blank `STOP`).
  - `observations.csv`: 1,480,409 rows, 1,249 exact duplicates (`DATE` in `YYYY-MM-DDTHH:MM:SSZ`, 69,531 blank `ENCOUNTER`, 51,831 blank `UNITS`).
  - HbA1c (`4548-4`): 31,234 rows, all in `%`. Unknown patients: 0.

### Likely Interview Questions (Phase 1)
1. **Why did you profile the CSVs with `all_varchar=true` instead of letting DuckDB infer types?**
   - Auto-inference can silently coerce or fail on mixed date formats (e.g., `YYYY-MM-DD` vs `YYYY-MM-DDTHH:MM:SSZ`) or malformed values. Reading as text lets us see every format and blank before writing cleaning rules.
2. **How do you make sure profiling doesn't leak patient data?**
   - `src/profile.ts` only queries `COUNT(*)`, `DISTINCT`, `IS NULL / trim() = ''`, `GROUP BY` on masked date shapes (`regexp_replace(..., '[0-9]', '9', 'g')`), and `UNITS` for HbA1c. No patient names, IDs, or individual rows are printed.
3. **Why DuckDB instead of loading everything into JS arrays or Postgres?**
   - DuckDB runs embedded in Node.js with zero server setup and processes 1.48M+ observation rows in seconds using vectorized SQL.

## Phase 2: Ingestion with Rejection Log
- **What we built:**
  - `src/db.ts` — shared DuckDB helper (`openDb`, `queryAll`, `quote`).
  - `src/ingest.ts` — loads all 4 CSVs as `all_varchar=true` with a 1-based `_row_num`, validates required fields (`Id`/`BIRTHDATE` for patients, `PATIENT`/`CODE`/`START` or `DATE`/`VALUE` for clinical tables), logs any rejected row into `rejected_rows (phase, table_name, row_num, reason)`, and stores valid rows in `raw_<table>`.
- **Why:** Never silently drop rows; keeping `rejected_rows` in DuckDB gives a queryable audit trail without printing any patient values.

### Likely Interview Questions (Phase 2)
1. **Why keep `rejected_rows` with only `(phase, table_name, row_num, reason)` instead of storing the full raw row in logs?**
   - Logging raw row text to stdout or files risks leaking patient names, SSNs, or addresses. Storing `table_name + row_num + reason` lets us audit *which* row failed and *why* without exposing PHI.

## Phase 3: Normalization
- **What we built (`src/normalize.ts`):**
  - **One date format (`YYYY-MM-DD`):** Converted `BIRTHDATE`, `DEATHDATE`, `START`, `STOP`, `DATE` to SQL `DATE` using `substr(trim(col), 1, 10)` (preserving calendar dates as written in the files, per PDF) and rejected impossible dates or `STOP < START`.
  - **Generic drug names:** Normalized `medications.DESCRIPTION` into `GENERIC_NAME` by stripping leading duration/volume prefixes, trailing strengths/forms, and salt suffixes.
  - **One unit per lab test:** Pinned HbA1c (`4548-4`) to `%` and enforced the modal non-blank unit per LOINC `CODE`, rejecting mismatched units as `invalid_unit`.
  - **Duplicates, blanks, unknown patients:** Deduplicated all 4 tables (`exact_duplicate`), converted optional blank strings to `NULL`, and rejected clinical rows with no matching patient (`unknown_patient`).
- **Verified Rule Counts:**
  - `observations`: 1,249 `exact_duplicate` rejected; 14,680 `invalid_unit` rejected; 1,464,480 timestamps normalized to `DATE`.
  - `medications`: 70 `invalid_date` rejected (`STOP < START`); 371,140 timestamps normalized to `DATE`; 327,429 `DESCRIPTION` values simplified to `GENERIC_NAME`.

### Likely Interview Questions (Phase 3)
1. **Why did you extract `substr(col, 1, 10)` instead of converting UTC timestamps to local timezone?**
   - The problem spec explicitly says: *"Use the calendar dates as written in the files."* Extracting the `YYYY-MM-DD` prefix avoids shifting dates across midnight due to timezone offsets.

## Phase 4: Research Query (Two Independent Ways)
- **What we built (`src/research.ts`):**
  - Answers: *"How many patients aged 18 or over when they started metformin, with type 2 diabetes, had at least one HbA1c above 5.7% after their first metformin date?"*
  - **Way 1 (SQL):** DuckDB CTEs joining `clean_patients`, `clean_conditions` (`CODE = '44054006'`), `clean_medications` (`GENERIC_NAME LIKE '%metformin%'`), and `clean_observations` (`CODE = '4548-4'`, `UNITS = '%'`, `NUMERIC_VALUE > 5.7`, `OBS_DATE > first_met_date`), with calendar age `first_met_date >= BIRTHDATE + INTERVAL 18 YEAR`.
  - **Way 2 (TypeScript):** Loads minimal columns into JS `Map`/`Set` structures and computes the answer imperatively using an explicit `(year, month, day)` age-18 check, asserting `sqlCount === tsCount`.
- **Verified Result:** `SQL count: 66`, `TS count: 66`, `Match: true`.

### Likely Interview Questions (Phase 4)
1. **Why check `first_met_date >= BIRTHDATE + INTERVAL 18 YEAR` instead of `date_diff('year', BIRTHDATE, first_met_date) >= 18`?**
   - `date_diff('year', ...)` only subtracts calendar years, so someone born in December 2000 would look 18 in January 2018. Adding `INTERVAL 18 YEAR` checks the exact 18th birthday.

## Phase 5: Privacy & Pseudonymization
- **What we built (`src/privacy.ts`):**
  - Created `private_patients`, `private_conditions`, `private_medications`, and `private_observations` using deterministic salted SHA-256 (`P_<16-hex>`) for `patient_id`.
  - Dropped all direct and indirect identifiers (`Id`, `SSN`, `DRIVERS`, `PASSPORT`, `FIRST`, `LAST`, `ADDRESS`, `ZIP`, `LAT`, `LON`, `BIRTHPLACE`, `ENCOUNTER`, `PAYER`).
  - Asserted 0 forbidden columns exist in any `private_*` table and 1-to-1 patient count (`3,539`).

### Likely Interview Questions (Phase 5)
1. **Why use salted SHA-256 instead of random UUIDs?**
   - Random UUIDs break reproducibility across re-runs. Salted SHA-256 is deterministic for a given `PSEUDONYM_SALT` (stable made-up IDs) while preventing reversal without the salt.

## Phase 6: Query API with Small-Count Refusal
- **What we built (`src/server.ts`):**
  - Express API serving only aggregate counts (`GET /api/research`, `GET /api/count/condition`, `GET /api/count/drug`, `GET /api/count/lab`, `GET /api/rejected`) plus an accessible HTML console on `/`.
  - Enforces a minimum cohort threshold of **10**: any query returning `< 10` patients is refused with HTTP `403` and no count is disclosed.
  - Verified in browser and via HTTP: `/api/research` returns `200` (`count: 66`), `/api/count/condition?code=44054006` returns `200` (`count: 382`), and `/api/count/condition?code=NO_SUCH_CODE` returns `403` refusal.
- **How to handle several queries that together reveal one person (Differencing / Composition Attacks):**
  1. **Query-set overlap / differencing guard:** Track the underlying `patient_id` bitset/hash of each answered query in a session. If a new query's cohort differs from a previously answered cohort by `< 10` patients (e.g., `|A| = 101`, `|A \ {x}| = 100`, so `|A| - |A \ {x}| = 1`), refuse the new query.
  2. **Privacy budget & query rounding / noise:** Round counts or add calibrated Laplace/Gaussian noise (Differential Privacy) so subtracting two large counts cannot isolate `1` individual, and cap total queries per session/researcher.

### Likely Interview Questions (Phase 6)
1. **Why isn't `count >= 10` alone enough to protect privacy?**
   - An attacker can run `count(diabetes)` = 382 and `count(diabetes AND NOT born_on_1980-05-03)` = 381, then subtract to learn that 1 diabetic patient was born on that date. That's why differencing detection and/or noise/rounding are needed.

## Phase 7: Bad-Input Tests
- **What we built (`src/test-bad-inputs.ts`):**
  - Self-contained synthetic test suite (`npm test`) that creates a temporary CSV folder & DuckDB database, runs `ingest -> normalize -> pseudonymize -> createApp`, and verifies 4 bad-input cases:
    1. HbA1c in wrong unit (`mmol/mol`) -> rejected as `invalid_unit`.
    2. Impossible date (`2021-02-30`) -> rejected as `invalid_date`.
    3. Record for unknown patient (`UNKNOWN_PAT_999`) -> rejected as `unknown_patient`.
    4. Query singling out 1 patient (`RARE_001`) -> refused with HTTP `403`.
- **Why:** Proves the pipeline rejects bad data into `rejected_rows` and enforces privacy thresholds without touching real/Coherent data.

### Likely Interview Questions (Phase 7)
1. **Why did you use synthetic temp CSVs in `npm test` instead of editing the real dataset?**
   - Keeps the test deterministic, fast (~2s), self-cleaning, and free of any real/Coherent patient records in the repo.

## Phase 8: Date Shifting & Differencing Guard
- **What we built:**
  - **Date shifting (`src/privacy.ts`):** Shifted all dates (`birth_date`, `death_date`, `start_date`, `stop_date`, `obs_date`) for each patient by the same deterministic per-patient offset (`[-180, +180]` days), while computing `is_adult_at_first_metformin` *before* shifting so leap-year boundaries cannot flip age-18 status.
  - **Differencing guard (`src/server.ts`):** Tracks `Set<string>` of `patient_id`s for each answered query in the session. If a new query's cohort differs from a prior query by `1..9` patients (subset difference `< 10`), it refuses with HTTP `403` (`differencingBlocked: true`).
  - **Verified (`npm test`):** 5/5 tests pass, including the differencing attack test (12 diabetes patients followed by 11 metformin patients -> diff = 1 -> `403`).

### Likely Interview Questions (Phase 8)
1. **Why decide adult status *before* shifting dates?**
   - Adding/subtracting days across leap years can shift `birth_date + 18 years` by 1 day relative to `first_metformin_date`. Computing `is_adult_at_first_metformin` before shifting guarantees the research answer is invariant.

## Phase 9: One-Command Pipeline & Fresh Run
- **What we built:**
  - `src/pipeline.ts` (`npm run pipeline -- --data <folder> [--serve]`) running ingestion, normalization, SQL+TS research verification, pseudonymization + date shifting, and post-shift verification in one command.
  - Updated `README.md` with setup and usage instructions.
- **Verified Fresh Run:** Deleted `clinical.duckdb` and ran `npm run pipeline -- --data D:\shivam\projects\dumero_project\coherent-clinical-data-csv`: completed in 39s with `SQL=66`, `TS=66`, `Post-shift private_* verification: 66`.

### Likely Interview Questions (Phase 9)
1. **How would you run this on a brand-new dataset folder from the judges?**
   - `npm run pipeline -- --data <new-folder> --serve` — no patient IDs, paths, or answers are hardcoded.

## Phase 10: One-Page Write-Up & Demo Script
- **What we built:**
  - `WRITEUP.md` — concise one-page design, limits, what was left out and why, and reference to `AI_LOG.md`.
  - `DEMO_SCRIPT.md` — 2–3 minute recording walkthrough covering the one-command pipeline, research answer (`66`), bad-input/differencing tests (`npm test`), and live Query API console.
