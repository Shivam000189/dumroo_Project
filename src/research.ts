import { createReadStream } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { closeDb, openDb, queryAll } from "./db.js";

export interface ResearchResult {
  sqlCount: number;
  csvCount: number;
  matched: boolean;
}

function isValidYmd(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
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

function splitCsvLine(line: string): string[] {
  if (!line.includes('"')) return line.split(",");
  const cols: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cols.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur);
  return cols;
}

async function streamCsv(
  filePath: string,
  onRow: (row: Record<string, string>) => void
): Promise<void> {
  const rl = createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  let headers: string[] | null = null;
  for await (const line of rl) {
    if (!line) continue;
    const cols = splitCsvLine(line);
    if (!headers) {
      headers = cols;
      continue;
    }
    const row: Record<string, string> = {};
    for (let i = 0; i < headers.length; i++) {
      row[headers[i]] = cols[i] ?? "";
    }
    onRow(row);
  }
}

async function computeFromRawCsvs(dataFolder: string): Promise<number> {
  const folder = resolve(dataFolder);

  const birthMap = new Map<string, string>();
  await streamCsv(join(folder, "patients.csv"), (r) => {
    const id = r.Id?.trim();
    const birth = r.BIRTHDATE?.trim().slice(0, 10);
    if (id && birth && isValidYmd(birth)) {
      birthMap.set(id, birth);
    }
  });

  const diabeticSet = new Set<string>();
  await streamCsv(join(folder, "conditions.csv"), (r) => {
    const pat = r.PATIENT?.trim();
    const start = r.START?.trim().slice(0, 10);
    if (pat && birthMap.has(pat) && r.CODE?.trim() === "44054006" && start && isValidYmd(start)) {
      diabeticSet.add(pat);
    }
  });

  const firstMetMap = new Map<string, string>();
  await streamCsv(join(folder, "medications.csv"), (r) => {
    const pat = r.PATIENT?.trim();
    const start = r.START?.trim().slice(0, 10);
    const desc = r.DESCRIPTION?.toLowerCase() ?? "";
    if (pat && birthMap.has(pat) && desc.includes("metformin") && start && isValidYmd(start)) {
      const prev = firstMetMap.get(pat);
      if (!prev || start < prev) firstMetMap.set(pat, start);
    }
  });

  const elevatedSet = new Set<string>();
  await streamCsv(join(folder, "observations.csv"), (r) => {
    if (r.CODE?.trim() !== "4548-4" || r.UNITS?.trim() !== "%") return;
    const pat = r.PATIENT?.trim();
    const obsDate = r.DATE?.trim().slice(0, 10);
    const val = Number(r.VALUE?.trim());
    if (!pat || !obsDate || !isValidYmd(obsDate) || Number.isNaN(val)) return;
    const firstMet = firstMetMap.get(pat);
    if (firstMet && obsDate > firstMet && val > 5.7) {
      elevatedSet.add(pat);
    }
  });

  let count = 0;
  for (const [id, firstMet] of firstMetMap) {
    const birth = birthMap.get(id);
    if (birth && diabeticSet.has(id) && elevatedSet.has(id) && isAtLeast18(birth, firstMet)) {
      count++;
    }
  }
  return count;
}

export async function runResearchQuery(
  dbPath = "clinical.duckdb",
  dataFolder?: string
): Promise<ResearchResult> {
  if (!dataFolder) {
    throw new Error("dataFolder is required for independent raw CSV verification");
  }

  const db = await openDb(dbPath);
  let sqlCount = 0;
  try {
    const [{ cnt }] = await queryAll<{ cnt: string }>(
      db.conn,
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
    sqlCount = Number(cnt);
  } finally {
    closeDb(db);
  }

  const csvCount = await computeFromRawCsvs(dataFolder);
  const matched = sqlCount === csvCount;
  if (!matched) {
    throw new Error(`Research check mismatch: SQL=${sqlCount} vs RawCSV=${csvCount}`);
  }

  return { sqlCount, csvCount, matched };
}

if (import.meta.url === `file:///${process.argv[1].replaceAll("\\", "/")}`) {
  const { values } = parseArgs({
    options: {
      db: { type: "string", default: "clinical.duckdb" },
      data: { type: "string" },
    },
  });
  if (!values.data) {
    throw new Error("Usage: npm run research -- --data <folder> [--db clinical.duckdb]");
  }
  const res = await runResearchQuery(values.db, values.data);
  console.log("=== Research Question Verification ===");
  console.log(`  SQL (clean_*): ${res.sqlCount}`);
  console.log(`  Raw CSV (TS):  ${res.csvCount}`);
  console.log(`  Match:         ${res.matched}`);
}
