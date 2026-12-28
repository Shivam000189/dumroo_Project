import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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

function getOrCreateSalt(dbPath: string): { salt: string; source: string } {
  if (process.env.PSEUDONYM_SALT) {
    return { salt: process.env.PSEUDONYM_SALT, source: "env:PSEUDONYM_SALT" };
  }
  const keyFile = `${dbPath}.key`;
  if (existsSync(keyFile)) {
    const existing = readFileSync(keyFile, "utf8").trim();
    if (existing.length > 0) return { salt: existing, source: keyFile };
  }
  const generated = randomBytes(32).toString("hex");
  writeFileSync(keyFile, `${generated}\n`, { encoding: "utf8", mode: 0o600 });
  return { salt: generated, source: keyFile };
}

export async function pseudonymize(dbPath = "clinical.duckdb") {
  const db = await openDb(dbPath);
  const { conn } = db;
  try {
  const { salt, source: saltSource } = getOrCreateSalt(dbPath);
  const pseudoExpr = (col: string) =>
    `'P_' || substr(sha256(concat(${quote(salt)}, ':', ${col})), 1, 16)`;

  await conn.run(`
    CREATE OR REPLACE TEMP TABLE patient_map AS
    SELECT
      Id AS raw_id,
      ${pseudoExpr("Id")} AS patient_id,
      (CAST(hash(Id || ${quote(salt)}) % 361 AS INTEGER) - 180) AS shift_days
    FROM clean_patients;

    CREATE OR REPLACE TABLE private_patients AS
    SELECT
      pm.patient_id,
      CAST(p.BIRTHDATE + pm.shift_days * INTERVAL 1 DAY AS DATE) AS birth_date,
      CAST(p.DEATHDATE + pm.shift_days * INTERVAL 1 DAY AS DATE) AS death_date,
      p.GENDER AS gender,
      p.RACE AS race,
      p.ETHNICITY AS ethnicity,
      p.MARITAL AS marital,
      (
        SELECT MIN(m.START_DATE) >= (p.BIRTHDATE + INTERVAL 18 YEAR)
        FROM clean_medications m
        WHERE m.PATIENT = p.Id AND m.GENERIC_NAME LIKE '%metformin%'
      ) AS is_adult_at_first_metformin
    FROM clean_patients p
    JOIN patient_map pm ON pm.raw_id = p.Id;

    CREATE OR REPLACE TABLE private_conditions AS
    SELECT
      pm.patient_id,
      CAST(c.START_DATE + pm.shift_days * INTERVAL 1 DAY AS DATE) AS start_date,
      CAST(c.STOP_DATE + pm.shift_days * INTERVAL 1 DAY AS DATE) AS stop_date,
      c.CODE AS code,
      c.DESCRIPTION AS description
    FROM clean_conditions c
    JOIN patient_map pm ON pm.raw_id = c.PATIENT;

    CREATE OR REPLACE TABLE private_medications AS
    SELECT
      pm.patient_id,
      CAST(m.START_DATE + pm.shift_days * INTERVAL 1 DAY AS DATE) AS start_date,
      CAST(m.STOP_DATE + pm.shift_days * INTERVAL 1 DAY AS DATE) AS stop_date,
      m.CODE AS code,
      m.DESCRIPTION AS description,
      m.GENERIC_NAME AS generic_name,
      m.REASONCODE AS reason_code,
      m.REASONDESCRIPTION AS reason_description
    FROM clean_medications m
    JOIN patient_map pm ON pm.raw_id = m.PATIENT;

    CREATE OR REPLACE TABLE private_observations AS
    SELECT
      pm.patient_id,
      CAST(o.OBS_DATE + pm.shift_days * INTERVAL 1 DAY AS DATE) AS obs_date,
      o.CODE AS code,
      o.DESCRIPTION AS description,
      o.VALUE AS value,
      o.NUMERIC_VALUE AS numeric_value,
      o.UNITS AS units,
      o.TYPE AS type
    FROM clean_observations o
    JOIN patient_map pm ON pm.raw_id = o.PATIENT;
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
    saltSource,
  };
  } finally {
    closeDb(db);
  }
}

export async function exportResearchDb(
  workDbPath = "clinical.duckdb",
  researchDbPath = "research.duckdb"
): Promise<void> {
  const db = await openDb(workDbPath);
  try {
    await db.conn.run(`ATTACH ${quote(researchDbPath)} AS rdb;`);
    for (const t of [
      "private_patients",
      "private_conditions",
      "private_medications",
      "private_observations",
      "rejected_rows",
    ]) {
      await db.conn.run(`CREATE OR REPLACE TABLE rdb.${t} AS SELECT * FROM main.${t};`);
    }
    const hasReceipt = await queryAll<{ name: string }>(
      db.conn,
      `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'main' AND table_name = 'pipeline_receipt'`
    );
    if (hasReceipt.length > 0) {
      await db.conn.run(
        `CREATE OR REPLACE TABLE rdb.pipeline_receipt AS SELECT * FROM main.pipeline_receipt;`
      );
    }
    await db.conn.run(`DETACH rdb;`);
  } finally {
    closeDb(db);
  }
}

if (import.meta.url === `file:///${process.argv[1].replaceAll("\\", "/")}`) {
  const { values } = parseArgs({
    options: {
      db: { type: "string", default: "clinical.duckdb" },
      out: { type: "string", default: "research.duckdb" },
    },
  });
  const res = await pseudonymize(values.db);
  await exportResearchDb(values.db, values.out);
  console.log("=== Phase 5: Privacy & Pseudonymization ===");
  console.log(`  Pseudonymized patients: ${res.patients} (salt: ${res.saltSource})`);
  console.log(`  Exported privacy-safe tables to ${values.out}`);
}
