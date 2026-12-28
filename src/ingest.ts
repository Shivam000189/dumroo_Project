import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { closeDb, openDb, queryAll, quote } from "./db.js";

const TABLES = ["patients", "conditions", "medications", "observations"] as const;

type TableName = (typeof TABLES)[number];

const REQUIRED_FIELDS: Record<TableName, string[]> = {
  patients: ["Id", "BIRTHDATE"],
  conditions: ["PATIENT", "CODE", "START"],
  medications: ["PATIENT", "CODE", "START"],
  observations: ["PATIENT", "CODE", "DATE", "VALUE"],
};

export async function ingest(dataFolder: string, dbPath = "clinical.duckdb") {
  const folder = resolve(dataFolder);
  const db = await openDb(dbPath);
  const { conn } = db;
  try {

  await conn.run(`
    CREATE OR REPLACE TABLE rejected_rows (
      phase VARCHAR,
      table_name VARCHAR,
      row_num BIGINT,
      reason VARCHAR
    );
  `);

  const summary: Array<{ table: string; loaded: number; rejected: number }> = [];

  for (const table of TABLES) {
    const file = join(folder, `${table}.csv`);
    if (!existsSync(file)) throw new Error(`Missing CSV file: ${file}`);

    await conn.run(`
      CREATE OR REPLACE TEMP TABLE tmp_${table} AS
      SELECT row_number() OVER () AS _row_num, *
      FROM read_csv(${quote(file)}, header=true, all_varchar=true);
    `);

    const missingChecks = REQUIRED_FIELDS[table].map(
      (col) => `("${col}" IS NULL OR trim("${col}") = '')`
    );
    const badCondition = missingChecks.join(" OR ");

    await conn.run(`
      INSERT INTO rejected_rows
      SELECT 'ingest', ${quote(table)}, _row_num,
        'missing_required_field'
      FROM tmp_${table}
      WHERE ${badCondition};
    `);

    await conn.run(`
      CREATE OR REPLACE TABLE raw_${table} AS
      SELECT * EXCLUDE (_row_num), _row_num
      FROM tmp_${table}
      WHERE NOT (${badCondition});
    `);

    const [{ loaded }] = await queryAll<{ loaded: string }>(
      conn,
      `SELECT count(*) AS loaded FROM raw_${table}`
    );
    const [{ rejected }] = await queryAll<{ rejected: string }>(
      conn,
      `SELECT count(*) AS rejected FROM rejected_rows WHERE phase = 'ingest' AND table_name = ${quote(table)}`
    );

    summary.push({
      table,
      loaded: Number(loaded),
      rejected: Number(rejected),
    });
  }

  return summary;
  } finally {
    closeDb(db);
  }
}

if (import.meta.url === `file:///${process.argv[1].replaceAll("\\", "/")}`) {
  const { values } = parseArgs({
    options: {
      data: { type: "string" },
      db: { type: "string", default: "clinical.duckdb" },
    },
  });
  if (!values.data) throw new Error("Usage: tsx src/ingest.ts --data <folder> [--db clinical.duckdb]");
  const summary = await ingest(values.data, values.db);
  console.log("=== Phase 2: Ingestion Summary ===");
  for (const row of summary) {
    console.log(`  ${row.table}: ${row.loaded} loaded, ${row.rejected} rejected`);
  }
}
