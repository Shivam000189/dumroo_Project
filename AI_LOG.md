# AI Log — Mini Clinical Data Platform

*An AI coding agent wrote the code and documentation under human direction and review.*

## What AI Was Used For
- Implementing the TypeScript + DuckDB + Express pipeline (`src/db.ts`, `src/ingest.ts`, `src/normalize.ts`, `src/research.ts`, `src/privacy.ts`, `src/receipt.ts`, `src/server.ts`, `src/pipeline.ts`) and automated test suites (`src/test-bad-inputs.ts`, `src/test-edge-cases.ts`).
- Running the browser and accessibility check on `http://localhost:3000/`.
- Drafting `README.md`, `NOTES.md`, `WRITEUP.md`, and `DEMO_SCRIPT.md`.

## What AI Got Wrong
1. **Windows DuckDB file locking:** `openDb()` initially did not close `DuckDBConnection` / `DuckDBInstance`, causing `npm test` to fail on Windows with an `IO Error`.
2. **DuckDB `UINT64` underflow:** `abs(hash(...)) % 361 - 180` in `src/privacy.ts` threw an unsigned 64-bit integer underflow when the modulo result was `< 180`.
3. **Count leak in 403 refusal message:** `src/server.ts` initially included `(${count})` in the HTTP 403 error string.
4. **Hardcoded default salt:** `src/privacy.ts` initially fell back to a hardcoded `"mini-clinical-platform-v1"` salt instead of generating a random `.key` file.
5. **Wrong `×10` Globulin unit conversion & over-aggressive rejection:**
   - Initially rejected 70 `medications` rows (0 metformin) with valid `START` and `STOP < START`, and rejected 14,680 valid `observations`.
   - Then wrongly multiplied `10834-0` (Globulin) `g/dL` rows (`2.4..4`) by `10` to match `g/L` (`2..3.5`), even though both had the same `2.0–4.0 g/dL` value range (the `g/L` label was a Synthea mislabel).
   - Also initially returned raw counts `< 10` on `/api/rejected`.
6. **Test assertion after date shifting:** `src/test-bad-inputs.ts` initially ordered by `obs_date DESC` to inspect the converted `32.0 g/L` row, which broke once `obs_date` was shifted per patient.
7. **Overstated privacy/attribution claims in docs:** Earlier docs attributed AI choices as human decisions and overstated indirect-identifier removal even though `gender`, `race`, `ethnicity`, `marital`, and shifted `birth_date`/`death_date` remain in `private_patients`.

## What Was Changed Based on Review & User Directives
- Added `closeDb()` (`conn.closeSync(); instance.closeSync()`) in `src/db.ts` and `finally` blocks across all modules.
- Cast `hash(...) % 361` to `INTEGER` before subtracting `180`.
- Removed `${count}` from all 403 refusal messages and added tests asserting counts `< 10` never appear in 403 responses or Answer Receipts.
- Removed the default salt; `src/privacy.ts` generates a random 32-byte key into `<dbPath>.key` on first run and reuses it.
- Updated `src/normalize.ts` to keep valid-`START` medications with `STOP_DATE_INVALID = TRUE`, enforce one unit per LOINC code (reporting multi-unit ranges, relabelling `10834-0` `g/L` -> `g/dL` with values unchanged, renaming `[iU]/L -> U/L` and `mL/min -> mL/min/{1.73_m2}`, requiring `%` for HbA1c, quarantining other mismatches).
- Updated `/api/rejected` in `src/server.ts` to suppress counts `< 10`.
- Switched Way 2 in `src/research.ts` to stream raw CSVs directly without sharing cleaning code, persisted `query_history` in DuckDB across restarts, and corrected all markdown docs to match the code.
