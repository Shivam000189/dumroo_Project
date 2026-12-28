import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, openDb, queryAll } from "./db.js";
import { ingest } from "./ingest.js";
import { normalize } from "./normalize.js";
import { exportResearchDb, pseudonymize } from "./privacy.js";
import { createApp } from "./server.js";

const tmpDir = mkdtempSync(join(tmpdir(), "clinical-bad-inputs-"));
const dbPath = join(tmpDir, "test.duckdb");
const researchDbPath = join(tmpDir, "research.duckdb");

try {
  // Build 12 synthetic patients so normal cohort queries pass >= 10
  const patientLines = [
    "Id,BIRTHDATE,DEATHDATE,SSN,DRIVERS,PASSPORT,PREFIX,FIRST,LAST,SUFFIX,MAIDEN,MARITAL,RACE,ETHNICITY,GENDER,BIRTHPLACE,ADDRESS,CITY,STATE,COUNTY,ZIP,LAT,LON,HEALTHCARE_EXPENSES,HEALTHCARE_COVERAGE",
  ];
  const condLines = ["START,STOP,PATIENT,ENCOUNTER,CODE,DESCRIPTION"];
  const medLines = [
    "START,STOP,PATIENT,PAYER,ENCOUNTER,CODE,DESCRIPTION,BASE_COST,PAYER_COVERAGE,DISPENSES,TOTALCOST,REASONCODE,REASONDESCRIPTION",
  ];
  const obsLines = ["DATE,PATIENT,ENCOUNTER,CODE,DESCRIPTION,VALUE,UNITS,TYPE"];

  for (let i = 1; i <= 13; i++) {
    const pid = `SYNTH_${i}`;
    patientLines.push(
      `${pid},1980-01-01,,999-00-000${i},,,Mr.,Test${i},User${i},,,S,white,nonhispanic,M,City,123 St,City,MA,County,01001,42.0,-71.0,100,50`
    );
    if (i <= 12) {
      condLines.push(`2020-01-01,,${pid},ENC_${i},44054006,Diabetes`);
    }
    if (i >= 2 && i <= 13) {
      condLines.push(`2020-01-01,,${pid},ENC_${i},OVERLAP_1,Overlap Condition`);
    }
    if (i <= 11) {
      medLines.push(
        `2021-01-01T08:00:00Z,,${pid},PAY_${i},ENC_${i},860975,Metformin hydrochloride 500 MG Oral Tablet,10,5,1,10,44054006,Diabetes`
      );
    }
    obsLines.push(
      `2021-06-01T08:00:00Z,${pid},ENC_${i},4548-4,Hemoglobin A1c,6.5,%,numeric`
    );
  }

  // Bad Input 1: Lab result in the wrong unit (HbA1c in mmol/mol instead of %)
  obsLines.push(`2021-06-01T08:00:00Z,SYNTH_1,ENC_1,4548-4,Hemoglobin A1c,48,mmol/mol,numeric`);

  // Bad Input 2: Impossible date (2021-02-30)
  condLines.push(`2021-02-30,,SYNTH_2,ENC_2,44054006,Diabetes`);

  // Bad Input 3: Record for an unknown patient
  obsLines.push(`2021-06-01T08:00:00Z,UNKNOWN_PAT_999,ENC_X,4548-4,Hemoglobin A1c,7.2,%,numeric`);

  // Rare condition affecting 7 patients (for Bad Input 4: singling-out query & no-count-leak check)
  for (let i = 1; i <= 7; i++) {
    condLines.push(`2022-01-01,,SYNTH_${i},ENC_${i},RARE_001,Rare Condition`);
  }

  // Bad Input 5: Medication with valid START and bad STOP (< START) should be kept & flagged
  medLines.push(
    `2021-05-01T08:00:00Z,2021-04-01T08:00:00Z,SYNTH_1,PAY_1,ENC_1,860975,Metformin hydrochloride 500 MG Oral Tablet,10,5,1,10,44054006,Diabetes`
  );

  // Globulin 10834-0 relabelling test: g/L and g/dL share the same range -> relabel g/L to g/dL without multiplying by 10
  for (let i = 1; i <= 10; i++) {
    obsLines.push(`2021-06-01T08:00:00Z,SYNTH_${i},ENC_${i},10834-0,Globulin,3.0,g/L,numeric`);
  }
  obsLines.push(`2021-06-01T08:00:00Z,SYNTH_11,ENC_11,10834-0,Globulin,3.2,g/dL,numeric`);
  // Blank unit on a numeric LOINC code that otherwise has a unit -> rejected as missing_unit
  obsLines.push(`2021-06-01T08:00:00Z,SYNTH_12,ENC_12,10834-0,Globulin,3.1,,numeric`);

  writeFileSync(join(tmpDir, "patients.csv"), patientLines.join("\n"));
  writeFileSync(join(tmpDir, "conditions.csv"), condLines.join("\n"));
  writeFileSync(join(tmpDir, "medications.csv"), medLines.join("\n"));
  writeFileSync(join(tmpDir, "observations.csv"), obsLines.join("\n"));

  await ingest(tmpDir, dbPath);
  const normReport = await normalize(dbPath);
  const priv1 = await pseudonymize(dbPath);
  assert.ok(existsSync(`${dbPath}.key`), "Random .key salt file must be created on first run");
  const keyBefore = readFileSync(`${dbPath}.key`, "utf8");
  const priv2 = await pseudonymize(dbPath);
  assert.equal(readFileSync(`${dbPath}.key`, "utf8"), keyBefore, "Existing .key salt must be reused");
  assert.equal(priv1.saltSource, priv2.saltSource);
  await exportResearchDb(dbPath, researchDbPath);

  // Verify research.duckdb has no raw_ or clean_ tables and no original identifiers
  const rdb = await openDb(researchDbPath);
  try {
    const tables = await queryAll<{ name: string }>(rdb.conn, `SHOW TABLES`);
    for (const { name } of tables) {
      assert.ok(!name.startsWith("raw_") && !name.startsWith("clean_"), `Unexpected non-private table: ${name}`);
    }
    const [{ leakedPat }] = await queryAll<{ leakedPat: string }>(
      rdb.conn,
      `SELECT count(*) AS leakedPat FROM private_patients WHERE patient_id LIKE 'SYNTH_%'`
    );
    assert.equal(Number(leakedPat), 0, "Original patient IDs must not appear in research.duckdb");
    const patCols = await queryAll<{ column_name: string }>(rdb.conn, `DESCRIBE private_patients`);
    const colNames = patCols.map((c) => c.column_name.toLowerCase());
    for (const forbidden of ["id", "ssn", "first", "last", "address", "zip"]) {
      assert.ok(!colNames.includes(forbidden), `Forbidden column ${forbidden} in research.duckdb`);
    }
  } finally {
    closeDb(rdb);
  }

  const db = await openDb(dbPath);
  try {
    const rej = await queryAll<{ table_name: string; reason: string; n: string }>(
      db.conn,
      `SELECT table_name, reason, count(*) AS n FROM rejected_rows GROUP BY 1, 2`
    );
    const findRej = (table: string, reason: string) =>
      Number(rej.find((r) => r.table_name === table && r.reason === reason)?.n ?? 0);

    assert.equal(findRej("observations", "invalid_unit"), 1, "Wrong-unit HbA1c should be rejected");
    assert.equal(findRej("observations", "missing_unit"), 1, "Blank unit on numeric LOINC should be rejected");
    assert.equal(findRej("conditions", "invalid_date"), 1, "Impossible date should be rejected");
    assert.equal(findRej("observations", "unknown_patient"), 1, "Unknown patient should be rejected");
    const flaggedStops = normReport.find((r) => r.rule === "flagged:invalid_stop_date")?.affected ?? 0;
    assert.equal(flaggedStops, 1, "Bad STOP with valid START should be kept and flagged");
    const relabelledUnits = normReport.find((r) => r.rule === "unit_relabelled_gl_to_gdl")?.affected ?? 0;
    assert.equal(relabelledUnits, 10, "g/L Globulin rows should be relabelled to g/dL");
    const [{ val }] = await queryAll<{ val: number }>(
      db.conn,
      `SELECT max(numeric_value) AS val FROM private_observations WHERE code = '10834-0' AND units = 'g/dL'`
    );
    assert.ok(Math.abs(val - 3.2) < 0.001, "Globulin values must remain unchanged (not multiplied by 10)");
  } finally {
    closeDb(db);
  }

  // Bad Input 4: Query built to single out < 10 patients (count = 7 -> HTTP 403, must NOT leak 7)
  const app = await createApp(researchDbPath);
  const server = app.listen(0);
  try {
    const { port } = server.address() as { port: number };
    const rareRes = await fetch(`http://localhost:${port}/api/count/condition?code=RARE_001`);
    assert.equal(rareRes.status, 403, "Small-cohort query must be refused with 403");
    const rareBody = (await rareRes.json()) as { error: string; suppressed?: boolean };
    assert.equal(rareBody.suppressed, true);
    assert.ok(!JSON.stringify(rareBody).includes("7"), "403 refusal must never leak the real count");

    const okRes = await fetch(`http://localhost:${port}/api/count/condition?code=44054006`);
    assert.equal(okRes.status, 200, "Cohort >= 10 should succeed");
    const okBody = (await okRes.json()) as { count: number };
    assert.equal(okBody.count, 12);

    // /api/rejected must suppress counts < 10
    const rejRes = await fetch(`http://localhost:${port}/api/rejected`);
    assert.equal(rejRes.status, 200);
    const rejBody = (await rejRes.json()) as { summary: Array<{ count: number | string }> };
    assert.ok(rejBody.summary.length > 0);
    for (const row of rejBody.summary) {
      assert.equal(row.count, "<10 (suppressed)", "/api/rejected must hide counts under 10");
    }
  } finally {
    server.close();
    app.locals.closeDb();
  }

  // Simulate server restart: new Express/DuckDB instance on research.duckdb must still block differencing
  const app2 = await createApp(researchDbPath);
  const server2 = app2.listen(0);
  try {
    const { port } = server2.address() as { port: number };
    const diffRes = await fetch(`http://localhost:${port}/api/count/drug?name=metformin`);
    assert.equal(diffRes.status, 403, "Differencing query (<10 diff) must be refused across restarts");
    const diffBody = (await diffRes.json()) as { error: string; differencingBlocked?: boolean };
    assert.equal(diffBody.differencingBlocked, true);
    assert.ok(!JSON.stringify(diffBody).includes("11"), "Differencing 403 must never leak the real count");

    // Overlapping cohorts where both non-shared parts are 1..9 (1 vs 1) must also be refused
    const overlapRes = await fetch(`http://localhost:${port}/api/count/condition?code=OVERLAP_1`);
    assert.equal(overlapRes.status, 403, "Overlapping cohort with both non-shared parts in 1..9 must be refused");
    const overlapBody = (await overlapRes.json()) as { differencingBlocked?: boolean };
    assert.equal(overlapBody.differencingBlocked, true);
  } finally {
    server2.close();
    app2.locals.closeDb();
  }

  console.log("=== Bad-Input, Salt-Key & Privacy Tests Passed (7/7) ===");
  console.log("  1. Lab result in wrong unit (mmol/mol) -> rejected (invalid_unit)");
  console.log("  2. Blank unit on numeric LOINC         -> rejected (missing_unit)");
  console.log("  3. Impossible date (2021-02-30)        -> rejected (invalid_date)");
  console.log("  4. Unknown patient (UNKNOWN_PAT_999)   -> rejected (unknown_patient)");
  console.log("  5. Bad STOP with valid START           -> kept & flagged (STOP_DATE_INVALID)");
  console.log("  6. Small-cohort query (7 < 10)         -> 403 without leaking count");
  console.log("  7. Differencing (subset + 1v1 overlap) -> 403 across restarts");
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
