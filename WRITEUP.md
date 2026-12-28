# Mini Clinical Data Platform — One-Page Design Write-Up

## Architecture & Design
The platform processes four clinical CSVs (`patients`, `conditions`, `medications`, `observations`) through four stages in an embedded DuckDB store (`clinical.duckdb`), exposed via an aggregate-only Express API (`src/server.ts`):
1. **Ingestion (`src/ingest.ts`):** Loads all columns as `VARCHAR` (`all_varchar=true`) with 1-based `_row_num`. Rows missing required keys/dates are logged to `rejected_rows (phase, table_name, row_num, reason)` rather than silently dropped, without writing PHI to stdout.
2. **Normalization (`src/normalize.ts`):** Standardizes dates/timestamps to calendar `DATE` (`substr(col, 1, 10)`), strips strengths/forms/salts into `GENERIC_NAME`, pins HbA1c (`4548-4`) to `%` and enforces one modal unit per LOINC code, deduplicates exact repeats (1,249 in `observations`), normalizes blanks to `NULL`, and rejects orphan records (`unknown_patient`).
3. **Dual-Checked Research Query (`src/research.ts`):** Computes the target cohort count independently in DuckDB SQL and TypeScript `Map`/`Set` logic (both returning `66`) and asserts they match.
4. **Privacy & Date Shifting (`src/privacy.ts`):** Replaces all direct/indirect identifiers and `ENCOUNTER`/`PAYER` IDs with deterministic salted SHA-256 `patient_id` (`P_<16-hex>`). Shifts every patient's dates by the same deterministic offset (`[-180, +180]` days) *after* computing `is_adult_at_first_metformin` so leap-year boundaries cannot alter the research answer.
5. **Query API & Differencing Guard (`src/server.ts`):** Serves only aggregate counts (`>= 10`), refusing smaller cohorts with HTTP `403`. Tracks prior answered cohorts in the session to block subset differencing (`< 10` patient difference between two queries).

## Limits & What Was Left Out
- **In-memory session differencing:** The differencing guard tracks cohorts in server memory for the current process; a multi-user production deployment would persist query audit logs per researcher and add differential privacy noise/rounding across overlapping arbitrary Boolean predicates.
- **Unit conversion:** Mismatched lab units (e.g. `mmol/mol` for HbA1c) are rejected into `rejected_rows` rather than mathematically converted, avoiding silent assumptions about lab calibration.
- **Single-node DuckDB:** Chosen for zero-server simplicity on ~1.9M rows; multi-terabyte scale would require a distributed warehouse.

## AI Log
See [AI_LOG.md](AI_LOG.md) for a full record of what AI wrote, bugs caught (Windows DuckDB file locking, DuckDB `UINT64` modulo underflow), and human decisions.
