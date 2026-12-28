import { parseArgs } from "node:util";
import { closeDb, openDb, queryAll } from "./db.js";

export interface RuleReport {
  rule: string;
  table: string;
  affected: number;
}

const GENERIC_DRUG_SQL = `
  trim(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          lower(trim(DESCRIPTION)),
          '^(\\d+(\\.\\d+)?\\s*(hr|ml|mg|l)\\s+|nda\\d+\\s+\\d+(\\.\\d+)?\\s*(ml|mg)\\s+)',
          ''
        ),
        '\\s+\\d+(\\.\\d+)?\\s*(mg|mcg|g|ml|l|%|unit|actuat|meq|hr).*$',
        ''
      ),
      '\\s+(hydrochloride|hcl|sodium|potassium|sulfate|tartrate|maleate|succinate|mesylate)$',
      ''
    )
  )
`;

export async function normalize(dbPath = "clinical.duckdb"): Promise<RuleReport[]> {
  const db = await openDb(dbPath);
  const { conn } = db;
  try {
  const report: RuleReport[] = [];

  await conn.run(`DELETE FROM rejected_rows WHERE phase = 'normalize';`);

  // 1. Patients: deduplicate, parse BIRTHDATE/DEATHDATE to YYYY-MM-DD, normalize blanks
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE dedup_patients AS
    SELECT *, row_number() OVER (
      PARTITION BY Id, BIRTHDATE, DEATHDATE, SSN, DRIVERS, PASSPORT, PREFIX, FIRST, LAST,
        SUFFIX, MAIDEN, MARITAL, RACE, ETHNICITY, GENDER, BIRTHPLACE, ADDRESS, CITY, STATE, COUNTY, ZIP
      ORDER BY _row_num
    ) AS _rn
    FROM raw_patients;

    INSERT INTO rejected_rows
    SELECT 'normalize', 'patients', _row_num, 'exact_duplicate'
    FROM dedup_patients WHERE _rn > 1;
  `);

  await conn.run(`
    CREATE OR REPLACE TEMP TABLE dated_patients AS
    SELECT *,
      TRY_CAST(substr(trim(BIRTHDATE), 1, 10) AS DATE) AS _birth_dt,
      CASE WHEN NULLIF(trim(DEATHDATE), '') IS NULL THEN NULL
           ELSE TRY_CAST(substr(trim(DEATHDATE), 1, 10) AS DATE) END AS _death_dt
    FROM dedup_patients WHERE _rn = 1;

    INSERT INTO rejected_rows
    SELECT 'normalize', 'patients', _row_num, 'invalid_date'
    FROM dated_patients
    WHERE _birth_dt IS NULL
       OR _birth_dt > CURRENT_DATE
       OR (NULLIF(trim(DEATHDATE), '') IS NOT NULL AND _death_dt IS NULL)
       OR (_death_dt IS NOT NULL AND _death_dt < _birth_dt);

    CREATE OR REPLACE TABLE clean_patients AS
    SELECT
      trim(Id) AS Id,
      _birth_dt AS BIRTHDATE,
      _death_dt AS DEATHDATE,
      NULLIF(trim(SSN), '') AS SSN,
      NULLIF(trim(DRIVERS), '') AS DRIVERS,
      NULLIF(trim(PASSPORT), '') AS PASSPORT,
      NULLIF(trim(PREFIX), '') AS PREFIX,
      trim(FIRST) AS FIRST,
      trim(LAST) AS LAST,
      NULLIF(trim(SUFFIX), '') AS SUFFIX,
      NULLIF(trim(MAIDEN), '') AS MAIDEN,
      NULLIF(trim(MARITAL), '') AS MARITAL,
      NULLIF(trim(RACE), '') AS RACE,
      NULLIF(trim(ETHNICITY), '') AS ETHNICITY,
      NULLIF(trim(GENDER), '') AS GENDER,
      NULLIF(trim(BIRTHPLACE), '') AS BIRTHPLACE,
      NULLIF(trim(ADDRESS), '') AS ADDRESS,
      NULLIF(trim(CITY), '') AS CITY,
      NULLIF(trim(STATE), '') AS STATE,
      NULLIF(trim(COUNTY), '') AS COUNTY,
      NULLIF(trim(ZIP), '') AS ZIP
    FROM dated_patients
    WHERE _birth_dt IS NOT NULL
      AND _birth_dt <= CURRENT_DATE
      AND NOT (NULLIF(trim(DEATHDATE), '') IS NOT NULL AND _death_dt IS NULL)
      AND NOT (_death_dt IS NOT NULL AND _death_dt < _birth_dt);
  `);

  // 2. Conditions: deduplicate, unknown patient, date format (YYYY-MM-DD)
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE dedup_conditions AS
    SELECT *, row_number() OVER (
      PARTITION BY START, STOP, PATIENT, ENCOUNTER, CODE, DESCRIPTION
      ORDER BY _row_num
    ) AS _rn
    FROM raw_conditions;

    INSERT INTO rejected_rows
    SELECT 'normalize', 'conditions', _row_num, 'exact_duplicate'
    FROM dedup_conditions WHERE _rn > 1;

    INSERT INTO rejected_rows
    SELECT 'normalize', 'conditions', _row_num, 'unknown_patient'
    FROM dedup_conditions c
    WHERE _rn = 1 AND NOT EXISTS (SELECT 1 FROM clean_patients p WHERE p.Id = trim(c.PATIENT));

    CREATE OR REPLACE TEMP TABLE valid_conditions AS
    SELECT c.*,
      TRY_CAST(substr(trim(START), 1, 10) AS DATE) AS _start_dt,
      CASE WHEN NULLIF(trim(STOP), '') IS NULL THEN NULL
           ELSE TRY_CAST(substr(trim(STOP), 1, 10) AS DATE) END AS _stop_dt
    FROM dedup_conditions c
    WHERE _rn = 1 AND EXISTS (SELECT 1 FROM clean_patients p WHERE p.Id = trim(c.PATIENT));

    INSERT INTO rejected_rows
    SELECT 'normalize', 'conditions', _row_num, 'invalid_date'
    FROM valid_conditions
    WHERE _start_dt IS NULL
       OR (NULLIF(trim(STOP), '') IS NOT NULL AND _stop_dt IS NULL)
       OR (_stop_dt IS NOT NULL AND _stop_dt < _start_dt);

    CREATE OR REPLACE TABLE clean_conditions AS
    SELECT
      _start_dt AS START_DATE,
      _stop_dt AS STOP_DATE,
      trim(PATIENT) AS PATIENT,
      NULLIF(trim(ENCOUNTER), '') AS ENCOUNTER,
      trim(CODE) AS CODE,
      trim(DESCRIPTION) AS DESCRIPTION
    FROM valid_conditions
    WHERE _start_dt IS NOT NULL
      AND NOT (NULLIF(trim(STOP), '') IS NOT NULL AND _stop_dt IS NULL)
      AND NOT (_stop_dt IS NOT NULL AND _stop_dt < _start_dt);
  `);

  // 3. Medications: deduplicate, unknown patient, timestamp -> YYYY-MM-DD, generic drug name
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE dedup_medications AS
    SELECT *, row_number() OVER (
      PARTITION BY START, STOP, PATIENT, PAYER, ENCOUNTER, CODE, DESCRIPTION,
        BASE_COST, PAYER_COVERAGE, DISPENSES, TOTALCOST, REASONCODE, REASONDESCRIPTION
      ORDER BY _row_num
    ) AS _rn
    FROM raw_medications;

    INSERT INTO rejected_rows
    SELECT 'normalize', 'medications', _row_num, 'exact_duplicate'
    FROM dedup_medications WHERE _rn > 1;

    INSERT INTO rejected_rows
    SELECT 'normalize', 'medications', _row_num, 'unknown_patient'
    FROM dedup_medications m
    WHERE _rn = 1 AND NOT EXISTS (SELECT 1 FROM clean_patients p WHERE p.Id = trim(m.PATIENT));

    CREATE OR REPLACE TEMP TABLE valid_medications AS
    SELECT m.*,
      TRY_CAST(substr(trim(START), 1, 10) AS DATE) AS _start_dt,
      CASE WHEN NULLIF(trim(STOP), '') IS NULL THEN NULL
           ELSE TRY_CAST(substr(trim(STOP), 1, 10) AS DATE) END AS _stop_dt
    FROM dedup_medications m
    WHERE _rn = 1 AND EXISTS (SELECT 1 FROM clean_patients p WHERE p.Id = trim(m.PATIENT));

    INSERT INTO rejected_rows
    SELECT 'normalize', 'medications', _row_num, 'invalid_date'
    FROM valid_medications
    WHERE _start_dt IS NULL
       OR (NULLIF(trim(STOP), '') IS NOT NULL AND _stop_dt IS NULL)
       OR (_stop_dt IS NOT NULL AND _stop_dt < _start_dt);

    CREATE OR REPLACE TABLE clean_medications AS
    SELECT
      _start_dt AS START_DATE,
      _stop_dt AS STOP_DATE,
      trim(PATIENT) AS PATIENT,
      NULLIF(trim(ENCOUNTER), '') AS ENCOUNTER,
      trim(CODE) AS CODE,
      trim(DESCRIPTION) AS DESCRIPTION,
      ${GENERIC_DRUG_SQL} AS GENERIC_NAME,
      NULLIF(trim(REASONCODE), '') AS REASONCODE,
      NULLIF(trim(REASONDESCRIPTION), '') AS REASONDESCRIPTION
    FROM valid_medications
    WHERE _start_dt IS NOT NULL
      AND NOT (NULLIF(trim(STOP), '') IS NOT NULL AND _stop_dt IS NULL)
      AND NOT (_stop_dt IS NOT NULL AND _stop_dt < _start_dt);
  `);

  // 4. Observations: deduplicate, unknown patient, timestamp -> YYYY-MM-DD, canonical unit per lab, numeric check
  await conn.run(`
    CREATE OR REPLACE TEMP TABLE dedup_observations AS
    SELECT *, row_number() OVER (
      PARTITION BY DATE, PATIENT, ENCOUNTER, CODE, DESCRIPTION, VALUE, UNITS, TYPE
      ORDER BY _row_num
    ) AS _rn
    FROM raw_observations;

    INSERT INTO rejected_rows
    SELECT 'normalize', 'observations', _row_num, 'exact_duplicate'
    FROM dedup_observations WHERE _rn > 1;

    INSERT INTO rejected_rows
    SELECT 'normalize', 'observations', _row_num, 'unknown_patient'
    FROM dedup_observations o
    WHERE _rn = 1 AND NOT EXISTS (SELECT 1 FROM clean_patients p WHERE p.Id = trim(o.PATIENT));

    CREATE OR REPLACE TEMP TABLE valid_observations_patient AS
    SELECT o.*,
      TRY_CAST(substr(trim(DATE), 1, 10) AS DATE) AS _obs_dt,
      CASE WHEN lower(trim(TYPE)) = 'numeric' THEN TRY_CAST(trim(VALUE) AS DOUBLE) ELSE NULL END AS _num_val
    FROM dedup_observations o
    WHERE _rn = 1 AND EXISTS (SELECT 1 FROM clean_patients p WHERE p.Id = trim(o.PATIENT));

    INSERT INTO rejected_rows
    SELECT 'normalize', 'observations', _row_num, 'invalid_date'
    FROM valid_observations_patient WHERE _obs_dt IS NULL;

    INSERT INTO rejected_rows
    SELECT 'normalize', 'observations', _row_num, 'invalid_numeric_value'
    FROM valid_observations_patient
    WHERE _obs_dt IS NOT NULL AND lower(trim(TYPE)) = 'numeric' AND _num_val IS NULL;

    CREATE OR REPLACE TEMP TABLE canonical_units AS
    SELECT CODE,
      CASE WHEN CODE = '4548-4' THEN '%' ELSE arg_max(unit, cnt) END AS canonical_unit
    FROM (
      SELECT trim(CODE) AS CODE, trim(UNITS) AS unit, count(*) AS cnt
      FROM valid_observations_patient
      WHERE NULLIF(trim(UNITS), '') IS NOT NULL
      GROUP BY 1, 2
    )
    GROUP BY CODE;

    INSERT INTO rejected_rows
    SELECT 'normalize', 'observations', o._row_num, 'invalid_unit'
    FROM valid_observations_patient o
    LEFT JOIN canonical_units cu ON cu.CODE = trim(o.CODE)
    WHERE o._obs_dt IS NOT NULL
      AND NOT (lower(trim(o.TYPE)) = 'numeric' AND o._num_val IS NULL)
      AND (
        (trim(o.CODE) = '4548-4' AND NULLIF(trim(o.UNITS), '') IS DISTINCT FROM '%')
        OR (cu.canonical_unit IS NOT NULL AND NULLIF(trim(o.UNITS), '') IS NOT NULL AND trim(o.UNITS) <> cu.canonical_unit)
      );

    CREATE OR REPLACE TABLE clean_observations AS
    SELECT
      o._obs_dt AS OBS_DATE,
      trim(o.PATIENT) AS PATIENT,
      NULLIF(trim(o.ENCOUNTER), '') AS ENCOUNTER,
      trim(o.CODE) AS CODE,
      trim(o.DESCRIPTION) AS DESCRIPTION,
      trim(o.VALUE) AS VALUE,
      o._num_val AS NUMERIC_VALUE,
      NULLIF(trim(o.UNITS), '') AS UNITS,
      lower(trim(o.TYPE)) AS TYPE
    FROM valid_observations_patient o
    LEFT JOIN canonical_units cu ON cu.CODE = trim(o.CODE)
    WHERE o._obs_dt IS NOT NULL
      AND NOT (lower(trim(o.TYPE)) = 'numeric' AND o._num_val IS NULL)
      AND NOT (
        (trim(o.CODE) = '4548-4' AND NULLIF(trim(o.UNITS), '') IS DISTINCT FROM '%')
        OR (cu.canonical_unit IS NOT NULL AND NULLIF(trim(o.UNITS), '') IS NOT NULL AND trim(o.UNITS) <> cu.canonical_unit)
      );
  `);

  // Collect rule counts
  const rejCounts = await queryAll<{ table_name: string; reason: string; n: string }>(
    conn,
    `SELECT table_name, reason, count(*) AS n
     FROM rejected_rows WHERE phase = 'normalize'
     GROUP BY 1, 2 ORDER BY 1, 2`
  );
  for (const r of rejCounts) {
    report.push({ rule: `rejected:${r.reason}`, table: r.table_name, affected: Number(r.n) });
  }

  // Normalization transformation counts (timestamps -> date, drug names simplified, blank optional fields)
  const [{ medDates }] = await queryAll<{ medDates: string }>(
    conn,
    `SELECT count(*) AS medDates FROM clean_medications`
  );
  const [{ obsDates }] = await queryAll<{ obsDates: string }>(
    conn,
    `SELECT count(*) AS obsDates FROM clean_observations`
  );
  const [{ genericChanged }] = await queryAll<{ genericChanged: string }>(
    conn,
    `SELECT count(*) AS genericChanged FROM clean_medications WHERE GENERIC_NAME <> lower(trim(DESCRIPTION))`
  );
  report.push({ rule: "timestamp_to_date", table: "medications", affected: Number(medDates) });
  report.push({ rule: "timestamp_to_date", table: "observations", affected: Number(obsDates) });
  report.push({ rule: "generic_drug_name", table: "medications", affected: Number(genericChanged) });

  return report;
  } finally {
    closeDb(db);
  }
}

if (import.meta.url === `file:///${process.argv[1].replaceAll("\\", "/")}`) {
  const { values } = parseArgs({ options: { db: { type: "string", default: "clinical.duckdb" } } });
  const report = await normalize(values.db);
  console.log("=== Phase 3: Normalization Rule Counts ===");
  for (const r of report) {
    console.log(`  [${r.table}] ${r.rule}: ${r.affected} rows`);
  }
}
