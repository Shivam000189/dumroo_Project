# Mini Clinical Data Platform — One-Page Design Write-Up

## Architecture & Design
The platform processes four clinical CSVs (`patients`, `conditions`, `medications`, `observations`) through four stages in an embedded DuckDB store (`clinical.duckdb`), exposed via an aggregate-only Express API (`src/server.ts`):
1. **Ingestion (`src/ingest.ts`):** Loads all columns as `VARCHAR` (`all_varchar=true`) with 1-based `_row_num`. Rows missing required keys/dates are logged to `rejected_rows (phase, table_name, row_num, reason)` rather than silently dropped, without writing PHI to stdout.
2. **Normalization (`src/normalize.ts`):**
   - Standardizes dates/timestamps to calendar `DATE` (`substr(col, 1, 10)`). Medications with a valid `START` and bad/inverted `STOP` (`70` rows, `0` metformin) are kept with `STOP_DATE = NULL` and `STOP_DATE_INVALID = TRUE`.
   - Simplifies `327,499` medication descriptions into `GENERIC_NAME`.
   - Requires `%` for HbA1c (`4548-4`), normalizes `[iU]/L` to `U/L` (`30` rows), and keeps other valid units rather than dropping less common units.
   - Deduplicates exact repeats (`1,249` in `observations`), normalizes blanks to `NULL`, and rejects orphan records (`unknown_patient`).
3. **Dual-Checked Research Query (`src/research.ts`):** Computes the target cohort count independently in DuckDB SQL and TypeScript `Map`/`Set` logic (both returning `66`) and asserts they match.
4. **Privacy & Date Shifting (`src/privacy.ts`):** Replaces all direct/indirect identifiers and `ENCOUNTER`/`PAYER` IDs with deterministic salted SHA-256 `patient_id` (`P_<16-hex>`), using a random 32-byte key generated into a gitignored `.key` file on first run (or `PSEUDONYM_SALT`). Shifts every patient's dates by the same per-patient offset (`[-180, +180]` days) derived from that key *after* computing `is_adult_at_first_metformin`, keeping the research answer invariant (`66`).
5. **Query API & Differencing Guard (`src/server.ts`):** Serves only aggregate counts (`>= 10`), refusing smaller cohorts with HTTP `403` without ever including the real count in the refusal message. The differencing-guard idea came from the fact that a minimum count alone can be beaten by subtracting two queries (e.g., `count(A) - count(A \ {x}) = 1`).

## Limits & What Was Left Out
- **Differencing guard scope:** Cohort history now persists in `query_history` inside `clinical.duckdb` across server restarts. However, the guard still only catches one cohort contained in another (subset difference `< 10` patients). It cannot catch multi-query non-subset compositions (combining 3+ overlapping queries such as `A ∪ B` and `A ∩ B` to isolate a small group), cross-dataset linking using external knowledge, or a full database reset (`clinical.duckdb` deleted). Defending against those requires differential privacy noise/rounding and a per-user privacy budget.
- **No unit conversion for HbA1c:** Non-`%` HbA1c rows are rejected into `rejected_rows` rather than converted.
- **Single-node DuckDB:** Chosen for zero-server simplicity on ~1.9M rows; multi-terabyte scale would require a distributed warehouse.

## AI Log
See [AI_LOG.md](AI_LOG.md) for what the AI agent wrote, what it got wrong, and what was changed.
