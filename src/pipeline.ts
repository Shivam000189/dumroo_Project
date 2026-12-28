import { parseArgs } from "node:util";
import { closeDb, openDb, queryAll, quote } from "./db.js";
import { ingest } from "./ingest.js";
import { normalize } from "./normalize.js";
import { exportResearchDb, pseudonymize } from "./privacy.js";
import { buildAnswerReceipt } from "./receipt.js";
import { runResearchQuery } from "./research.js";
import { createApp } from "./server.js";

const { values } = parseArgs({
  options: {
    data: { type: "string" },
    db: { type: "string", default: "clinical.duckdb" },
    researchDb: { type: "string", default: "research.duckdb" },
    serve: { type: "boolean", default: false },
    port: { type: "string", default: "3000" },
  },
});

if (!values.data) {
  throw new Error("Usage: npm run pipeline -- --data <folder> [--db clinical.duckdb] [--serve] [--port 3000]");
}

const dbPath = values.db;

console.log("1/4 Ingesting CSVs...");
const ingestSummary = await ingest(values.data, dbPath);
for (const row of ingestSummary) {
  console.log(`  ${row.table}: ${row.loaded} loaded, ${row.rejected} rejected`);
}

console.log("\n2/4 Normalizing...");
const normReport = await normalize(dbPath);
for (const r of normReport) {
  console.log(`  [${r.table}] ${r.rule}: ${r.affected} rows`);
}

console.log("\n3/4 Computing research answer (SQL vs Raw CSV)...");
const research = await runResearchQuery(dbPath, values.data);
console.log(`  SQL=${research.sqlCount}, RawCSV=${research.csvCount}, Match=${research.matched}`);

console.log("\n4/4 Pseudonymizing & shifting dates...");
const priv = await pseudonymize(dbPath);
console.log(`  Pseudonymized patients: ${priv.patients} (salt: ${priv.saltSource})`);

// Verify research answer on private_* after date shifting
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
  const postShiftCount = Number(cnt);
  if (postShiftCount !== research.sqlCount) {
    throw new Error(`Post-shift research mismatch: ${postShiftCount} vs ${research.sqlCount}`);
  }
  console.log(`  Post-shift private_* verification: ${postShiftCount} (matches ${research.sqlCount})`);

  const receipt = await buildAnswerReceipt({
    dataFolder: values.data,
    normReport,
    researchCount: postShiftCount,
  });
  await db.conn.run(`
    CREATE OR REPLACE TABLE pipeline_receipt (receipt_json VARCHAR);
    INSERT INTO pipeline_receipt VALUES (${quote(JSON.stringify(receipt))});
  `);
  console.log("\n=== Answer Receipt ===");
  console.log(JSON.stringify(receipt, null, 2));
} finally {
  closeDb(db);
}

await exportResearchDb(dbPath, values.researchDb);
console.log(`\nExported privacy-safe database to ${values.researchDb}`);

if (values.serve) {
  const app = await createApp(values.researchDb);
  const port = Number(values.port);
  app.listen(port, () => {
    console.log(`\nQuery API listening on http://localhost:${port}`);
  });
}
