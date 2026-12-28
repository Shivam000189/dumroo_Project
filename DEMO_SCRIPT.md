# Demo Script (2–3 Minutes)

1. **Intro & Setup (15s)**
   - Show the repo (`README.md`, `src/`) and note that no CSVs, `.duckdb`, or `.key` files are committed (`.gitignore`).

2. **One-Command Pipeline, Unit Rules & Research Answer (45s)**
   - Run:
     ```bash
     npm run pipeline -- --data D:\shivam\projects\dumero_project\coherent-clinical-data-csv
     ```
   - Point out the terminal output:
     - Ingestion row counts matching the spec (`3,539`, `35,874`, `371,210`, `1,480,409`).
     - Multi-unit LOINC ranges printed, `12,773` Globulin `g/L -> g/dL` relabellings (values unchanged), `14,670` equivalent-unit renames, `70` bad-STOP medications kept & flagged (`0` metformin), `1,249` exact duplicates rejected.
     - Independent SQL vs Raw-CSV check: both return **`66`** (`Match=true`), post-shift `private_*` verification returns **`66`**, and the Answer Receipt includes all 4 CSV SHA-256 hashes.

3. **Bad-Input, Edge-Case & Privacy Tests (45s)**
   - Run:
     ```bash
     npm test
     ```
   - Show both test suites passing:
     - `test-bad-inputs.ts`: wrong HbA1c unit (`mmol/mol`), Globulin `g/L -> g/dL` relabelling (unchanged values), impossible date (`2021-02-30`), unknown patient, bad `STOP` kept & flagged, small-cohort `403` and `/api/rejected` without leaking counts `< 10`, and differencing `403` persisting across server restart.
     - `test-edge-cases.ts`: full pipeline on a second synthetic folder (no metformin, duplicates, bad dates, blanks, age exactly 18, HbA1c exactly 5.7, same-day HbA1c, and `< 10` receipt suppression).

4. **Live Query API & Web Console (30s)**
   - Run `npm run serve` and open `http://localhost:3000`.
   - Click **Run Research Query** -> shows `status: 200, count: 66`.
   - Query `NO_SUCH_CODE` -> shows `status: 403` refusal without revealing any count.
