# Demo Script (2–3 Minutes)

1. **Intro & Setup (15s)**
   - Show the repo (`README.md`, `src/`) and note that no CSVs or patient data are committed (`.gitignore`).

2. **One-Command Pipeline & Research Answer (45s)**
   - Run:
     ```bash
     npm run pipeline -- --data D:\shivam\projects\dumero_project\coherent-clinical-data-csv
     ```
   - Point out the 4 stages in the terminal output:
     - Ingestion row counts matching the spec (`3,539`, `35,874`, `371,210`, `1,480,409`).
     - Normalization rule counts (`1,249` exact duplicates removed, `70` invalid medication dates, `14,680` non-canonical lab units, `327,429` generic drug names).
     - Independent SQL vs TypeScript check: both return **`66`** (`Match=true`), and post-shift `private_*` verification also returns **`66`**.

3. **Bad-Input & Privacy Tests (45s)**
   - Run:
     ```bash
     npm test
     ```
   - Show all 5 automated assertions passing:
     1. Wrong lab unit (`mmol/mol`) -> rejected (`invalid_unit`)
     2. Impossible date (`2021-02-30`) -> rejected (`invalid_date`)
     3. Unknown patient (`UNKNOWN_PAT_999`) -> rejected (`unknown_patient`)
     4. Single-patient query (`count = 1 < 10`) -> refused (`HTTP 403`)
     5. Differencing attack (`12` vs `11`, diff `= 1 < 10`) -> refused (`HTTP 403`)

4. **Live Query API & Web Console (30s)**
   - Run `npm run serve` and open `http://localhost:3000`.
   - Click **Run Research Query** -> shows `status: 200, count: 66`.
   - Query `NO_SUCH_CODE` -> shows `status: 403` refusal.
