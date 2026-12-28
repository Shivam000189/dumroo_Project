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
    WHERE _start_dt IS NULL;

    CREATE OR REPLACE TABLE clean_medications AS
    SELECT
      _start_dt AS START_DATE,
      CASE
        WHEN NULLIF(trim(STOP), '') IS NULL THEN NULL
        WHEN _stop_dt IS NULL OR _stop_dt < _start_dt THEN NULL
        ELSE _stop_dt
      END AS STOP_DATE,
      (
        NULLIF(trim(STOP), '') IS NOT NULL
        AND (_stop_dt IS NULL OR _stop_dt < _start_dt)
      ) AS STOP_DATE_INVALID,
      trim(PATIENT) AS PATIENT,
      NULLIF(trim(ENCOUNTER), '') AS ENCOUNTER,
      trim(CODE) AS CODE,
      trim(DESCRIPTION) AS DESCRIPTION,
      ${GENERIC_DRUG_SQL} AS GENERIC_NAME,
      NULLIF(trim(REASONCODE), '') AS REASONCODE,
      NULLIF(trim(REASONDESCRIPTION), '') AS REASONDESCRIPTION
    FROM valid_medications
    WHERE _start_dt IS NOT NULL;
  `);

  // 4. Observations: deduplicate, unknown patient, timestamp -> YYYY-MM-DD, one unit per LOINC code, numeric check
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
  `);

  // Report multi-unit LOINC codes and value ranges (no patient data)
  const multiUnitRanges = await queryAll<{
    code: string;
    units: string;
    n: string;
    min_val: number | null;
    max_val: number | null;
  }>(
    conn,
    `
    WITH multi AS (
      SELECT trim(CODE) AS code
      FROM valid_observations_patient
      WHERE NULLIF(trim(UNITS), '') IS NOT NULL
      GROUP BY 1 HAVING count(DISTINCT trim(UNITS)) > 1
    )
    SELECT trim(o.CODE) AS code, trim(o.UNITS) AS units, count(*) AS n,
      min(o._num_val) AS min_val, max(o._num_val) AS max_val
    FROM valid_observations_patient o
    JOIN multi m ON m.code = trim(o.CODE)
    WHERE NULLIF(trim(o.UNITS), '') IS NOT NULL
    GROUP BY 1, 2 ORDER BY 1, n DESC
    `
  );
  if (multiUnitRanges.length > 0) {
    console.log("  Multi-unit LOINC ranges:");
    for (const r of multiUnitRanges) {
      console.log(`    ${r.code} [${r.units}]: n=${r.n}, range=${r.min_val}..${r.max_val}`);
    }
  }

  await conn.run(`
    CREATE OR REPLACE TEMP TABLE canonical_units AS
    SELECT CODE,
      CASE
        WHEN CODE = '4548-4' THEN '%'
        WHEN CODE = '10834-0' THEN 'g/dL'
        ELSE arg_max(unit, cnt)
      END AS canonical_unit
    FROM (
      SELECT trim(CODE) AS CODE, trim(UNITS) AS unit, count(*) AS cnt
      FROM valid_observations_patient
      WHERE NULLIF(trim(UNITS), '') IS NOT NULL
      GROUP BY 1, 2
    )
    GROUP BY CODE;

    CREATE OR REPLACE TEMP TABLE unit_mapped_observations AS
    SELECT
      o.*,
      cu.canonical_unit,
      CASE
        WHEN trim(o.CODE) = '4548-4' THEN trim(o.UNITS)
        WHEN trim(o.CODE) = '10834-0' AND trim(o.UNITS) IN ('g/L', 'g/dL') THEN 'g/dL'
        WHEN cu.canonical_unit = 'U/L' AND trim(o.UNITS) = '[iU]/L' THEN 'U/L'
        WHEN trim(o.CODE) = '33914-3' AND cu.canonical_unit = 'mL/min/{1.73_m2}' AND trim(o.UNITS) = 'mL/min' THEN 'mL/min/{1.73_m2}'
        ELSE NULLIF(trim(o.UNITS), '')
      END AS _norm_unit,
      o._num_val AS _norm_num_val,
      trim(o.VALUE) AS _norm_val_str,
      (trim(o.CODE) = '10834-0' AND trim(o.UNITS) = 'g/L') AS _was_relabelled_gdl,
      (
        (cu.canonical_unit = 'U/L' AND trim(o.UNITS) = '[iU]/L')
        OR (trim(o.CODE) = '33914-3' AND cu.canonical_unit = 'mL/min/{1.73_m2}' AND trim(o.UNITS) = 'mL/min')
      ) AS _was_renamed
    FROM valid_observations_patient o
    LEFT JOIN canonical_units cu ON cu.CODE = trim(o.CODE)
    WHERE o._obs_dt IS NOT NULL
      AND NOT (lower(trim(o.TYPE)) = 'numeric' AND o._num_val IS NULL);

    INSERT INTO rejected_rows
    SELECT 'normalize', 'observations', _row_num, 'missing_unit'
    FROM unit_mapped_observations
    WHERE lower(trim(TYPE)) = 'numeric'
      AND canonical_unit IS NOT NULL
      AND _norm_unit IS NULL;

    INSERT INTO rejected_rows
    SELECT 'normalize', 'observations', _row_num, 'invalid_unit'
    FROM unit_mapped_observations
    WHERE NOT (lower(trim(TYPE)) = 'numeric' AND canonical_unit IS NOT NULL AND _norm_unit IS NULL)
      AND (
        (trim(CODE) = '4548-4' AND _norm_unit IS DISTINCT FROM '%')
        OR (canonical_unit IS NOT NULL AND _norm_unit IS NOT NULL AND _norm_unit <> canonical_unit)
      );

    CREATE OR REPLACE TABLE clean_observations AS
    SELECT
      _obs_dt AS OBS_DATE,
      trim(PATIENT) AS PATIENT,
      NULLIF(trim(ENCOUNTER), '') AS ENCOUNTER,
      trim(CODE) AS CODE,
      trim(DESCRIPTION) AS DESCRIPTION,
      _norm_val_str AS VALUE,
      _norm_num_val AS NUMERIC_VALUE,
      _norm_unit AS UNITS,
      lower(trim(TYPE)) AS TYPE
    FROM unit_mapped_observations
    WHERE NOT (lower(trim(TYPE)) = 'numeric' AND canonical_unit IS NOT NULL AND _norm_unit IS NULL)
      AND NOT (
        (trim(CODE) = '4548-4' AND _norm_unit IS DISTINCT FROM '%')
        OR (canonical_unit IS NOT NULL AND _norm_unit IS NOT NULL AND _norm_unit <> canonical_unit)
      );
  `);

  const missingUnitByCode = await queryAll<{ code: string; n: string }>(
    conn,
    `SELECT trim(o.CODE) AS code, count(*) AS n
     FROM raw_observations o
     JOIN rejected_rows r
       ON r.phase = 'normalize' AND r.table_name = 'observations'
      AND r.reason = 'missing_unit' AND r.row_num = o._row_num
     GROUP BY 1 ORDER BY n DESC, 1`
  );
  if (missingUnitByCode.length > 0) {
    console.log("  Missing unit counts by LOINC code:");
    for (const r of missingUnitByCode) {
      console.log(`    ${r.code}: ${r.n}`);
    }
  }

  const multiAfter = await queryAll<{ code: string }>(
    conn,
    `SELECT CODE AS code FROM clean_observations WHERE UNITS IS NOT NULL GROUP BY 1 HAVING count(DISTINCT UNITS) > 1`
  );
  if (multiAfter.length > 0) {
    throw new Error(`Multiple units remain for LOINC codes: ${multiAfter.map((r) => r.code).join(", ")}`);
  }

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
  const [{ flaggedStops }] = await queryAll<{ flaggedStops: string }>(
    conn,
    `SELECT count(*) AS flaggedStops FROM clean_medications WHERE STOP_DATE_INVALID`
  );
  const [{ unitRelabelledGdl }] = await queryAll<{ unitRelabelledGdl: string }>(
    conn,
    `SELECT count(*) AS unitRelabelledGdl FROM unit_mapped_observations WHERE _was_relabelled_gdl`
  );
  const [{ unitRenamed }] = await queryAll<{ unitRenamed: string }>(
    conn,
    `SELECT count(*) AS unitRenamed FROM unit_mapped_observations WHERE _was_renamed`
  );
  report.push({ rule: "flagged:invalid_stop_date", table: "medications", affected: Number(flaggedStops) });
  report.push({ rule: "unit_relabelled_gl_to_gdl", table: "observations", affected: Number(unitRelabelledGdl) });
  report.push({ rule: "unit_renamed_equivalent", table: "observations", affected: Number(unitRenamed) });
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
