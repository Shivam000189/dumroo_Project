# Mini Clinical Data Platform (`dumroo_Project`)

Privacy-preserving clinical data pipeline built for Dumroo Hackathon 2026 (Problem 3) using TypeScript, Node.js, DuckDB, and Express.

## Setup
```bash
npm install
```

## One-Command Pipeline
Run the full pipeline (ingestion -> normalization -> research verification -> pseudonymization & date shifting) on any folder containing `patients.csv`, `conditions.csv`, `medications.csv`, and `observations.csv`:

```bash
npm run pipeline -- --data /path/to/coherent-clinical-data-csv
```

To also start the Query API & accessible web console on `http://localhost:3000`:
```bash
npm run pipeline -- --data /path/to/coherent-clinical-data-csv --serve
```

## Individual Commands
- `npm run profile -- --data <folder>` — profile raw CSVs as text without printing patient values
- `npm run ingest -- --data <folder>` — load CSVs into DuckDB with `rejected_rows` logging
- `npm run normalize` — standardize dates, generic drug names, lab units, duplicates, blanks, and unknown patients
- `npm run research` — compute the research answer two independent ways (SQL + TypeScript)
- `npm run privacy` — create `private_*` tables with salted SHA-256 `patient_id` and per-patient date shifting
- `npm run serve` — start the aggregate-only Query API (`http://localhost:3000`)
- `npm test` — run the 5 synthetic bad-input & differencing-guard tests
