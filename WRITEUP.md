# Mini Clinical Data Platform — One-Page Design Write-Up

## Architecture & Design
The platform processes four clinical CSVs (`patients`, `conditions`, `medications`, `observations`) through four stages in an embedded DuckDB store (`clinical.duckdb`), exposed via an aggregate-only Express API (`src/server.ts`):
1. **Ingestion (`src/ingest.ts`):** Loads all columns as `VARCHAR` (`all_varchar=true`) with 1-based `_row_num`. Rows missing required keys/dates are logged to `rejected_rows (phase, table_name, row_num, reason)` rather than silently dropped, without writing PHI to stdout.
2. **Normalization (`src/normalize.ts`):**
   - Standardizes dates/timestamps to calendar `DATE` (`substr(col, 1, 10)`). Medications with a valid `START` and bad/inverted `STOP` (`70` rows, `0` metformin) are kept with `STOP_DATE = NULL` and `STOP_DATE_INVALID = TRUE`.
   - Simplifies `327,499` medication descriptions into `GENERIC_NAME`.
   - Enforces one unit per LOINC code: prints units and value ranges for multi-unit codes, requires `%` for HbA1c (`4548-4`), relabels Globulin (`10834-0`) `g/L` (`2..3.5`) to `g/dL` (`12,773` rows) without multiplying by 10 because both labels share the same `2.0–4.0 g/dL` physiological range, renames range-supported equivalent labels (`[iU]/L` -> `U/L` on `1742-6`, `1920-8`, `6768-6`; `mL/min` -> `mL/min/{1.73_m2}` on `33914-3`; `14,670` rows total), and quarantines any other unit mismatch (`invalid_unit`).
   - Deduplicates exact repeats (`1,249` in `observations`), normalizes blanks to `NULL`, and rejects orphan records (`unknown_patient`).
3. **Dual-Checked Research Query (`src/research.ts`):** Computes the target cohort count independently in DuckDB SQL on `clean_*` tables and via a streaming raw-CSV TypeScript reader (`node:fs` + `readline`) sharing no cleaning code (both return `66`).
4. **Privacy & Date Shifting (`src/privacy.ts`):** Replaces direct identifiers (`Id`, `SSN`, `DRIVERS`, `PASSPORT`, names, `ADDRESS`, `ZIP`, `LAT`, `LON`, `BIRTHPLACE`) and `ENCOUNTER`/`PAYER` IDs with deterministic salted SHA-256 `patient_id` (`P_<16-hex>`), using a random 32-byte key generated into a gitignored `.key` file on first run (or `PSEUDONYM_SALT`). Shifts every patient's dates by the same per-patient offset (`[-180, +180]` days) derived from that key *after* computing `is_adult_at_first_metformin`, keeping the research answer invariant (`66`). Note: `gender`, `race`, `ethnicity`, `marital`, and shifted `birth_date`/`death_date` remain in `private_patients` for demographic/age analysis, so not all quasi-identifiers are removed.
5. **Query API, Receipt & Differencing Guard (`src/server.ts`, `src/receipt.ts`):** Serves only aggregate counts (`>= 10`), refusing smaller cohorts with HTTP `403` without ever including the real count in the refusal message. Generates an Answer Receipt (`GET /api/receipt`) with question, rules, counts, and input CSV SHA-256 hashes (suppressing counts `< 10`). The differencing-guard idea came from the fact that a minimum count alone can be beaten by subtracting two queries (e.g., `count(A) - count(A \ {x}) = 1`).

## Limits & What Was Left Out
- **Differencing guard scope:** Cohort history persists in `query_history` inside `research.duckdb` across server restarts, and refuses any query where both non-shared parts against an earlier cohort are `< 10` (covering both subset differences `1..9` and two-sided `1..9` overlaps). What still gets through: queries where one non-shared part is `< 10` and the other is `>= 10`, multi-query non-subset compositions (combining 3+ overlapping queries such as `A ∪ B` and `A ∩ B` to isolate a small group), cross-dataset linking using external knowledge, or deleting `research.duckdb`.
- **Remaining quasi-identifiers in `private_patients`:** `gender`, `race`, `ethnicity`, `marital`, and shifted `birth_date`/`death_date` are kept in the internal store; the Query API mitigates re-identification by returning only aggregate counts `>= 10`.
- **No unit conversion for HbA1c:** Non-`%` HbA1c rows are quarantined into `rejected_rows` rather than converted.

## AI Log
See [AI_LOG.md](AI_LOG.md) for what the AI agent wrote, what it got wrong, and what was changed.
