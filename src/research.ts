import { parseArgs } from "node:util";
import { closeDb, openDb, queryAll } from "./db.js";

export interface ResearchResult {
  sqlCount: number;
  tsCount: number;
  matched: boolean;
}

function isAtLeast18(birthYmd: string, refYmd: string): boolean {
  const [by, bm, bd] = birthYmd.split("-").map(Number);
  const [ry, rm, rd] = refYmd.split("-").map(Number);
  if (ry - by > 18) return true;
  if (ry - by < 18) return false;
  if (rm > bm) return true;
  if (rm < bm) return false;
  return rd >= bd;
}

export async function runResearchQuery(dbPath = "clinical.duckdb"): Promise<ResearchResult> {
  const db = await openDb(dbPath);
  const { conn } = db;
  try {

  // Way 1: Declarative SQL in DuckDB
  const [{ cnt }] = await queryAll<{ cnt: string }>(
    conn,
    `
    WITH first_metformin AS (
      SELECT PATIENT, MIN(START_DATE) AS first_met_date
      FROM clean_medications
      WHERE GENERIC_NAME LIKE '%metformin%'
      GROUP BY PATIENT
    ),
    diabetic_patients AS (
      SELECT DISTINCT PATIENT
      FROM clean_conditions
      WHERE CODE = '44054006'
    ),
    elevated_hba1c AS (
      SELECT DISTINCT o.PATIENT
      FROM clean_observations o
      JOIN first_metformin fm ON fm.PATIENT = o.PATIENT
      WHERE o.CODE = '4548-4'
        AND o.UNITS = '%'
        AND o.NUMERIC_VALUE > 5.7
        AND o.OBS_DATE > fm.first_met_date
    )
    SELECT count(*) AS cnt
    FROM clean_patients p
    JOIN first_metformin fm ON fm.PATIENT = p.Id
    JOIN diabetic_patients d ON d.PATIENT = p.Id
    JOIN elevated_hba1c h ON h.PATIENT = p.Id
    WHERE fm.first_met_date >= (p.BIRTHDATE + INTERVAL 18 YEAR);
    `
  );
  const sqlCount = Number(cnt);

  // Way 2: Independent TypeScript Set/Map computation
  const patients = await queryAll<{ Id: string; BIRTHDATE: string }>(
    conn,
    `SELECT Id, CAST(BIRTHDATE AS VARCHAR) AS BIRTHDATE FROM clean_patients`
  );
  const birthMap = new Map(patients.map((p) => [p.Id, p.BIRTHDATE]));

  const diabetesRows = await queryAll<{ PATIENT: string }>(
    conn,
    `SELECT DISTINCT PATIENT FROM clean_conditions WHERE CODE = '44054006'`
  );
  const diabeticSet = new Set(diabetesRows.map((r) => r.PATIENT));

  const metRows = await queryAll<{ PATIENT: string; START_DATE: string }>(
    conn,
    `SELECT PATIENT, CAST(START_DATE AS VARCHAR) AS START_DATE
     FROM clean_medications WHERE lower(DESCRIPTION) LIKE '%metformin%'`
  );
  const firstMetMap = new Map<string, string>();
  for (const r of metRows) {
    const prev = firstMetMap.get(r.PATIENT);
    if (!prev || r.START_DATE < prev) firstMetMap.set(r.PATIENT, r.START_DATE);
  }

  const hba1cRows = await queryAll<{ PATIENT: string; OBS_DATE: string; NUMERIC_VALUE: number }>(
    conn,
    `SELECT PATIENT, CAST(OBS_DATE AS VARCHAR) AS OBS_DATE, NUMERIC_VALUE
     FROM clean_observations WHERE CODE = '4548-4' AND UNITS = '%'`
  );
  const elevatedSet = new Set<string>();
  for (const r of hba1cRows) {
    const firstMet = firstMetMap.get(r.PATIENT);
    if (firstMet && r.OBS_DATE > firstMet && r.NUMERIC_VALUE > 5.7) {
      elevatedSet.add(r.PATIENT);
    }
  }

  let tsCount = 0;
  for (const [id, firstMet] of firstMetMap) {
    const birth = birthMap.get(id);
    if (birth && diabeticSet.has(id) && elevatedSet.has(id) && isAtLeast18(birth, firstMet)) {
      tsCount++;
    }
  }

  const matched = sqlCount === tsCount;
  if (!matched) {
    throw new Error(`Research check mismatch: SQL=${sqlCount} vs TS=${tsCount}`);
  }

  return { sqlCount, tsCount, matched };
  } finally {
    closeDb(db);
  }
}

if (import.meta.url === `file:///${process.argv[1].replaceAll("\\", "/")}`) {
  const { values } = parseArgs({ options: { db: { type: "string", default: "clinical.duckdb" } } });
  const res = await runResearchQuery(values.db);
  console.log("=== Phase 4: Research Question Result ===");
  console.log(`  SQL count: ${res.sqlCount}`);
  console.log(`  TS count:  ${res.tsCount}`);
  console.log(`  Match:     ${res.matched}`);
}
