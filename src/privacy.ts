import { parseArgs } from "node:util";
import { closeDb, openDb, queryAll, quote } from "./db.js";

const FORBIDDEN_COLUMNS = new Set([
  "id",
  "patient",
  "encounter",
  "payer",
  "ssn",
  "drivers",
  "passport",
  "prefix",
  "first",
  "last",
  "suffix",
  "maiden",
  "address",
  "city",
  "state",
  "county",
  "zip",
  "lat",
  "lon",
  "birthplace",
]);

export async function pseudonymize(dbPath = "clinical.duckdb") {
  const db = await openDb(dbPath);
  const { conn } = db;
  try {
  const salt = process.env.PSEUDONYM_SALT ?? "mini-clinical-platform-v1";
  const pseudoExpr = (col: string) =>
    `'P_' || substr(sha256(concat(${quote(salt)}, ':', ${col})), 1, 16)`;

  await conn.run(`
    CREATE OR REPLACE TABLE private_patients AS
    SELECT
      ${pseudoExpr("Id")} AS patient_id,
      BIRTHDATE AS birth_date,
      DEATHDATE AS death_date,
      GENDER AS gender,
      RACE AS race,
      ETHNICITY AS ethnicity,
      MARITAL AS marital
    FROM clean_patients;

    CREATE OR REPLACE TABLE private_conditions AS
    SELECT
      ${pseudoExpr("PATIENT")} AS patient_id,
      START_DATE AS start_date,
      STOP_DATE AS stop_date,
      CODE AS code,
      DESCRIPTION AS description
    FROM clean_conditions;

    CREATE OR REPLACE TABLE private_medications AS
    SELECT
      ${pseudoExpr("PATIENT")} AS patient_id,
      START_DATE AS start_date,
      STOP_DATE AS stop_date,
      CODE AS code,
      DESCRIPTION AS description,
      GENERIC_NAME AS generic_name,
      REASONCODE AS reason_code,
      REASONDESCRIPTION AS reason_description
    FROM clean_medications;

    CREATE OR REPLACE TABLE private_observations AS
    SELECT
      ${pseudoExpr("PATIENT")} AS patient_id,
      OBS_DATE AS obs_date,
      CODE AS code,
      DESCRIPTION AS description,
      VALUE AS value,
      NUMERIC_VALUE AS numeric_value,
      UNITS AS units,
      TYPE AS type
    FROM clean_observations;
  `);

  // Verify no forbidden identifier or encounter columns exist in any private_* table
  for (const t of ["private_patients", "private_conditions", "private_medications", "private_observations"]) {
    const cols = await queryAll<{ column_name: string }>(conn, `DESCRIBE ${t}`);
    for (const { column_name } of cols) {
      if (FORBIDDEN_COLUMNS.has(column_name.toLowerCase())) {
        throw new Error(`Forbidden identifier column '${column_name}' found in ${t}`);
      }
    }
  }

  const [{ rawPatients }] = await queryAll<{ rawPatients: string }>(
    conn,
    `SELECT count(DISTINCT Id) AS rawPatients FROM clean_patients`
  );
  const [{ pseudoPatients }] = await queryAll<{ pseudoPatients: string }>(
    conn,
    `SELECT count(DISTINCT patient_id) AS pseudoPatients FROM private_patients`
  );
  if (rawPatients !== pseudoPatients) {
    throw new Error(`Pseudonym collision: ${rawPatients} vs ${pseudoPatients}`);
  }

  return {
    patients: Number(pseudoPatients),
    saltSource: process.env.PSEUDONYM_SALT ? "env:PSEUDONYM_SALT" : "default-v1",
  };
  } finally {
    closeDb(db);
  }
}

if (import.meta.url === `file:///${process.argv[1].replaceAll("\\", "/")}`) {
  const { values } = parseArgs({ options: { db: { type: "string", default: "clinical.duckdb" } } });
  const res = await pseudonymize(values.db);
  console.log("=== Phase 5: Privacy & Pseudonymization ===");
  console.log(`  Pseudonymized patients: ${res.patients} (salt: ${res.saltSource})`);
  console.log("  Verified: 0 identifier/encounter columns in private_* tables.");
}
