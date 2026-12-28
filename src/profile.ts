import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DuckDBInstance } from "@duckdb/node-api";

const TABLES = ["patients", "conditions", "medications", "observations"];
const HBA1C = "4548-4";

const { values } = parseArgs({ options: { data: { type: "string" } } });
if (!values.data) throw new Error("Usage: npm run profile -- --data <folder>");
const folder = resolve(values.data);

const db = await (await DuckDBInstance.create(":memory:")).connect();
const rows = async (sql: string) => (await db.runAndReadAll(sql)).getRowObjectsJson();
const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
const ident = (s: string) => `"${s.replaceAll('"', '""')}"`;

// Prints only counts, column names and value shapes, never patient values.
for (const table of TABLES) {
  const file = join(folder, `${table}.csv`);
  if (!existsSync(file)) throw new Error(`Missing file: ${table}.csv`);
  await db.run(`CREATE TABLE ${table} AS SELECT * FROM read_csv(${quote(file)}, header=true, all_varchar=true)`);

  const [{ total, uniq }] = await rows(
    `SELECT count(*) AS total, (SELECT count(*) FROM (SELECT DISTINCT * FROM ${table})) AS uniq FROM ${table}`);
  console.log(`\n=== ${table}: ${total} rows, ${Number(total) - Number(uniq)} exact duplicates`);

  for (const { column_name } of await rows(`DESCRIBE ${table}`)) {
    const col = String(column_name);
    const [{ blanks }] = await rows(
      `SELECT count(*) AS blanks FROM ${table} WHERE ${ident(col)} IS NULL OR trim(${ident(col)}) = ''`);
    console.log(`  ${col}: ${blanks} blank`);

    if (/date|start|stop/i.test(col)) {
      const shapes = await rows(
        `SELECT regexp_replace(${ident(col)}, '[0-9]', '9', 'g') AS shape, count(*) AS n
         FROM ${table} WHERE ${ident(col)} IS NOT NULL GROUP BY 1 ORDER BY n DESC LIMIT 5`);
      console.log("    formats:", shapes.map((s) => `${s.shape} (${s.n})`).join(", "));
    }
  }
}

console.log("\nHbA1c units:", await rows(
  `SELECT UNITS, count(*) AS n FROM observations WHERE CODE = ${quote(HBA1C)} GROUP BY 1`));
console.log("Records with unknown patient:");
for (const table of TABLES.slice(1)) {
  const [{ n }] = await rows(
    `SELECT count(*) AS n FROM ${table} t WHERE NOT EXISTS (SELECT 1 FROM patients p WHERE p.Id = t.PATIENT)`);
  console.log(`  ${table}: ${n}`);
}
