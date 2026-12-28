# dumroo_Project

Project repository for `dumroo_Project`.

# Build notes
## Phase 1: data profile
- What: `src/profile.ts` loads the 4 CSVs into DuckDB and reports rows, duplicates, blanks, date formats, HbA1c units and unknown patients.
- Why: see the real problems in the data before writing cleaning rules.
- Why DuckDB: handles large CSVs with no database server.
- Why all columns as text: nothing gets silently converted or lost.
- Privacy: prints counts and formats, not patient values.
