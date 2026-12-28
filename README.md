# Mini Clinical Data Platform (`dumroo_Project`)

Privacy-preserving clinical data pipeline built for Dumroo Hackathon 2026 (Problem 3) using TypeScript, Node.js, DuckDB, and Express.

## Prerequisites & Setup
- **Node.js:** v22+ (tested on Node.js `v22.18.0`)
- **Install dependencies:**
  ```bash
  npm install
  ```

## Get the Data
1. Download the Coherent Data Set CSV archive from the hackathon problem PDF (`coherent-clinical-data-csv.zip`, ~45 MB).
2. Unzip it anywhere outside git tracking (e.g. `coherent-clinical-data-csv/` — already in `.gitignore`) so the folder contains `patients.csv`, `conditions.csv`, `medications.csv`, and `observations.csv`.
3. Pass that folder path via `--data`:

## One-Command Pipeline
Run the full pipeline (ingestion -> normalization -> SQL vs raw-CSV research verification -> pseudonymization & date shifting -> export `research.duckdb`) on any folder with the same CSV layout:

```bash
npm run pipeline -- --data /path/to/coherent-clinical-data-csv
```

To also start the Query API & accessible web console on `http://localhost:3000` (which opens only `research.duckdb`):
```bash
npm run pipeline -- --data /path/to/coherent-clinical-data-csv --serve
```

## Individual Commands
- `npm run profile -- --data <folder>` — profile raw CSVs as text without printing patient values
- `npm run ingest -- --data <folder>` — load CSVs into `clinical.duckdb` with `rejected_rows` logging
- `npm run normalize` — standardize dates, generic drug names, lab units, duplicates, blanks, and unknown patients
- `npm run research -- --data <folder>` — compute the research answer two independent ways (SQL + raw CSV)
- `npm run privacy` — create `private_*` tables with `.key` salt + date shifting and export `research.duckdb`
- `npm run serve` — start the aggregate-only Query API (`http://localhost:3000`, opens `research.duckdb`)
- `npm test` — run bad-input, privacy, and edge-case pipeline tests
