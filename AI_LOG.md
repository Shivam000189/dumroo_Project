# AI Log — Mini Clinical Data Platform

*An AI coding agent wrote the code and documentation under human direction and review.*

## What AI Was Used For
- Implementing the TypeScript + DuckDB + Express pipeline (`src/db.ts`, `src/ingest.ts`, `src/normalize.ts`, `src/research.ts`, `src/privacy.ts`, `src/server.ts`, `src/pipeline.ts`) and synthetic bad-input tests (`src/test-bad-inputs.ts`).
- Running the browser and accessibility check on `http://localhost:3000/`.
- Drafting `README.md`, `NOTES.md`, `WRITEUP.md`, and `DEMO_SCRIPT.md`.

## What AI Got Wrong
1. **Windows DuckDB file locking:** `openDb()` initially did not close `DuckDBConnection` / `DuckDBInstance`, causing `npm test` to fail on Windows with an `IO Error` when reopening the database across pipeline steps.
2. **DuckDB `UINT64` underflow:** `abs(hash(...)) % 361 - 180` in `src/privacy.ts` threw an unsigned 64-bit integer underflow when the modulo result was `< 180`.
3. **Count leak in 403 refusal message:** `src/server.ts` initially included `(${count})` in the HTTP 403 error string, leaking the exact suppressed count.
4. **Hardcoded default salt:** `src/privacy.ts` initially fell back to a hardcoded `"mini-clinical-platform-v1"` salt instead of generating a random secret key.
5. **Over-aggressive rejection in normalization:**
   - Initially rejected 70 `medications` rows (0 of which were metformin) that had a valid `START` date and `STOP < START`, instead of keeping them with `STOP_DATE` flagged.
   - Initially rejected 14,680 valid `observations` (`33914-3` `mL/min`, `6768-6`/`1742-6`/`1920-8` `[iU]/L`, `10834-0` `g/dL`) because they used a less common unit than the modal unit for that LOINC code.
6. **Overstated attribution in docs:** Earlier `AI_LOG.md` / `NOTES.md` phrasing attributed AI implementation choices as if the human author had made them.

## What Was Changed Based on Review & User Directives
- Added `closeDb()` (`conn.closeSync(); instance.closeSync()`) in `src/db.ts` and `finally` blocks across all modules.
- Cast `hash(...) % 361` to `INTEGER` before subtracting `180`.
- Removed `${count}` from all 403 refusal messages and added an explicit test asserting the suppressed count does not appear in the 403 JSON response.
- Removed the default salt; `src/privacy.ts` now generates a random 32-byte hex key into a gitignored `.key` file (`<dbPath>.key`) on first run and reuses it for both `patient_id` hashes and `shift_days`.
- Updated `src/normalize.ts` to keep `medications` with valid `START` and flag bad `STOP` (`STOP_DATE = NULL, STOP_DATE_INVALID = TRUE`), and to require `%` only for HbA1c (`4548-4`) while normalizing `[iU]/L` -> `U/L` and keeping other valid units.
- Corrected `AI_LOG.md`, `WRITEUP.md`, and `NOTES.md` to accurately reflect the code and attribute authorship honestly.
