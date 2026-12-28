import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, openDb, queryAll } from "./db.js";
import { ingest } from "./ingest.js";
import { normalize } from "./normalize.js";
import { pseudonymize } from "./privacy.js";
import { buildAnswerReceipt } from "./receipt.js";
import { runResearchQuery } from "./research.js";

const tmpDir = mkdtempSync(join(tmpdir(), "clinical-edge-cases-"));
const dbPath = join(tmpDir, "edge.duckdb");

try {
  const patients = [
    "Id,BIRTHDATE,DEATHDATE,SSN,DRIVERS,PASSPORT,PREFIX,FIRST,LAST,SUFFIX,MAIDEN,MARITAL,RACE,ETHNICITY,GENDER,BIRTHPLACE,ADDRESS,CITY,STATE,COUNTY,ZIP,LAT,LON,HEALTHCARE_EXPENSES,HEALTHCARE_COVERAGE",
    // EDGE_1: age exactly 18 on first metformin date (2002-05-10 -> 2020-05-10) -> COUNTS
    "EDGE_1,2002-05-10,,999-00-0001,,,,Pat,One,,,S,white,nonhispanic,F,City,1 St,City,MA,County,,42,-71,10,5",
    // EDGE_2: blank optional fields + duplicate observation -> COUNTS
    "EDGE_2,1980-01-01,,999-00-0002,,,,Pat,Two,,,,white,nonhispanic,M,City,2 St,City,MA,County,,42,-71,10,5",
    // EDGE_3: no metformin -> DOES NOT COUNT
    "EDGE_3,1980-01-01,,999-00-0003,,,,Pat,Three,,,,white,nonhispanic,M,City,3 St,City,MA,County,,42,-71,10,5",
    // EDGE_4: 1 day under 18 (2002-05-11 -> 2020-05-10) -> DOES NOT COUNT
    "EDGE_4,2002-05-11,,999-00-0004,,,,Pat,Four,,,,white,nonhispanic,F,City,4 St,City,MA,County,,42,-71,10,5",
    // EDGE_5: HbA1c exactly 5.7 -> DOES NOT COUNT
    "EDGE_5,1980-01-01,,999-00-0005,,,,Pat,Five,,,,white,nonhispanic,M,City,5 St,City,MA,County,,42,-71,10,5",
    // EDGE_6: HbA1c on same day as first metformin -> DOES NOT COUNT
    "EDGE_6,1980-01-01,,999-00-0006,,,,Pat,Six,,,,white,nonhispanic,M,City,6 St,City,MA,County,,42,-71,10,5",
    // EDGE_7: bad metformin START date (2020-02-30) -> rejected, DOES NOT COUNT
    "EDGE_7,1980-01-01,,999-00-0007,,,,Pat,Seven,,,,white,nonhispanic,M,City,7 St,City,MA,County,,42,-71,10,5",
  ];

  const conditions = [
    "START,STOP,PATIENT,ENCOUNTER,CODE,DESCRIPTION",
    "2019-01-01,,EDGE_1,E1,44054006,Diabetes",
    "2019-01-01,,EDGE_2,,44054006,Diabetes",
    "2019-01-01,,EDGE_3,E3,44054006,Diabetes",
    "2019-01-01,,EDGE_4,E4,44054006,Diabetes",
    "2019-01-01,,EDGE_5,E5,44054006,Diabetes",
    "2019-01-01,,EDGE_6,E6,44054006,Diabetes",
    "2019-01-01,,EDGE_7,E7,44054006,Diabetes",
  ];

  const medications = [
    "START,STOP,PATIENT,PAYER,ENCOUNTER,CODE,DESCRIPTION,BASE_COST,PAYER_COVERAGE,DISPENSES,TOTALCOST,REASONCODE,REASONDESCRIPTION",
    "2020-05-10T09:00:00Z,,EDGE_1,P1,E1,860975,Metformin hydrochloride 500 MG Oral Tablet,10,5,1,10,,",
    "2020-01-01T09:00:00Z,,EDGE_2,P2,,860975,Metformin hydrochloride 500 MG Oral Tablet,10,5,1,10,,",
    // EDGE_3 has no metformin
    "2020-05-10T09:00:00Z,,EDGE_4,P4,E4,860975,Metformin hydrochloride 500 MG Oral Tablet,10,5,1,10,,",
    "2020-01-01T09:00:00Z,,EDGE_5,P5,E5,860975,Metformin hydrochloride 500 MG Oral Tablet,10,5,1,10,,",
    "2020-01-01T09:00:00Z,,EDGE_6,P6,E6,860975,Metformin hydrochloride 500 MG Oral Tablet,10,5,1,10,,",
    "2020-02-30T09:00:00Z,,EDGE_7,P7,E7,860975,Metformin hydrochloride 500 MG Oral Tablet,10,5,1,10,,",
  ];

  const observations = [
    "DATE,PATIENT,ENCOUNTER,CODE,DESCRIPTION,VALUE,UNITS,TYPE",
    "2020-05-11T08:00:00Z,EDGE_1,E1,4548-4,Hemoglobin A1c,5.8,%,numeric",
    // Exact duplicate for EDGE_2
    "2020-02-01T08:00:00Z,EDGE_2,,4548-4,Hemoglobin A1c,6.2,%,numeric",
    "2020-02-01T08:00:00Z,EDGE_2,,4548-4,Hemoglobin A1c,6.2,%,numeric",
    "2020-02-01T08:00:00Z,EDGE_3,E3,4548-4,Hemoglobin A1c,7.0,%,numeric",
    "2020-05-11T08:00:00Z,EDGE_4,E4,4548-4,Hemoglobin A1c,6.5,%,numeric",
    "2020-02-01T08:00:00Z,EDGE_5,E5,4548-4,Hemoglobin A1c,5.7,%,numeric",
    "2020-01-01T12:00:00Z,EDGE_6,E6,4548-4,Hemoglobin A1c,6.5,%,numeric",
    "2020-03-01T08:00:00Z,EDGE_7,E7,4548-4,Hemoglobin A1c,6.5,%,numeric",
  ];

  writeFileSync(join(tmpDir, "patients.csv"), patients.join("\n"));
  writeFileSync(join(tmpDir, "conditions.csv"), conditions.join("\n"));
  writeFileSync(join(tmpDir, "medications.csv"), medications.join("\n"));
  writeFileSync(join(tmpDir, "observations.csv"), observations.join("\n"));

  await ingest(tmpDir, dbPath);
  const norm = await normalize(dbPath);
  const dups = norm.find((r) => r.table === "observations" && r.rule === "rejected:exact_duplicate")?.affected ?? 0;
  const badDates = norm.find((r) => r.table === "medications" && r.rule === "rejected:invalid_date")?.affected ?? 0;
  assert.equal(dups, 1, "Exact duplicate observation must be rejected");
  assert.equal(badDates, 1, "Impossible metformin START date must be rejected");

  const research = await runResearchQuery(dbPath, tmpDir);
  assert.equal(research.sqlCount, 2, "Only EDGE_1 and EDGE_2 should match");
  assert.equal(research.csvCount, 2, "Raw CSV path must also return 2");
  assert.equal(research.matched, true);

  await pseudonymize(dbPath);
  const db = await openDb(dbPath);
  try {
    const [{ cnt }] = await queryAll<{ cnt: string }>(
      db.conn,
      `
      WITH first_metformin AS (
        SELECT patient_id, MIN(start_date) AS first_met_date
        FROM private_medications WHERE generic_name LIKE '%metformin%' GROUP BY patient_id
      ),
      diabetic_patients AS (
        SELECT DISTINCT patient_id FROM private_conditions WHERE code = '44054006'
      ),
      elevated_hba1c AS (
        SELECT DISTINCT o.patient_id
        FROM private_observations o
        JOIN first_metformin fm ON fm.patient_id = o.patient_id
        WHERE o.code = '4548-4' AND o.units = '%' AND o.numeric_value > 5.7 AND o.obs_date > fm.first_met_date
      )
      SELECT count(*) AS cnt
      FROM private_patients p
      JOIN first_metformin fm ON fm.patient_id = p.patient_id
      JOIN diabetic_patients d ON d.patient_id = p.patient_id
      JOIN elevated_hba1c h ON h.patient_id = p.patient_id
      WHERE p.is_adult_at_first_metformin;
      `
    );
    assert.equal(Number(cnt), 2, "Post-shift private_* count must remain 2");
  } finally {
    closeDb(db);
  }

  const receipt = await buildAnswerReceipt({
    dataFolder: tmpDir,
    normReport: norm,
    researchCount: research.sqlCount,
  });
  assert.equal(Object.keys(receipt.inputFileHashes).length, 4, "All 4 CSV SHA-256 hashes required");
  assert.deepEqual(
    receipt.result,
    { suppressed: true, threshold: 10 },
    "Receipt must suppress research count < 10"
  );
  for (const r of receipt.rulesApplied) {
    assert.equal(
      r.rowsAffected,
      "<10 (suppressed)",
      `Rule count < 10 must be suppressed in receipt (${r.rule})`
    );
  }

  console.log("=== Edge-Case Pipeline Test Passed (SQL=2, RawCSV=2, PostShift=2, ReceiptSuppressed=true) ===");
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
