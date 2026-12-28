import express from "express";
import { parseArgs } from "node:util";
import { closeDb, openDb, queryAll, quote } from "./db.js";

const MIN_COUNT = 10;

function checkDifferencing(
  history: Set<string>[],
  candidate: Set<string>
): boolean {
  for (const prev of history) {
    let onlyNew = 0;
    let onlyPrev = 0;
    for (const id of candidate) if (!prev.has(id)) onlyNew++;
    for (const id of prev) if (!candidate.has(id)) onlyPrev++;
    if (onlyNew + onlyPrev === 0) continue; // exact repeat query is safe
    if ((onlyNew === 0 && onlyPrev < MIN_COUNT) || (onlyPrev === 0 && onlyNew < MIN_COUNT)) {
      return true;
    }
  }
  return false;
}

async function suppressOrSend(
  res: express.Response,
  cohort: Set<string>,
  history: Set<string>[],
  onAccept: (cohort: Set<string>) => Promise<void>,
  payload: Record<string, unknown>
) {
  const count = cohort.size;
  if (count < MIN_COUNT) {
    return res.status(403).json({
      error: `Refused: cohort size is under the privacy threshold of ${MIN_COUNT}.`,
      suppressed: true,
      threshold: MIN_COUNT,
    });
  }
  if (checkDifferencing(history, cohort)) {
    return res.status(403).json({
      error: `Refused: cohort differs by fewer than ${MIN_COUNT} patients from a prior query (differencing attack guard).`,
      suppressed: true,
      differencingBlocked: true,
      threshold: MIN_COUNT,
    });
  }
  await onAccept(cohort);
  return res.json({ count, ...payload });
}

export async function createApp(dbPath = "research.duckdb") {
  const db = await openDb(dbPath);
  const { conn } = db;
  const app = express();
  app.locals.closeDb = () => closeDb(db);

  await conn.run(`
    CREATE TABLE IF NOT EXISTS query_history (
      patient_ids VARCHAR
    );
  `);
  const saved = await queryAll<{ patient_ids: string }>(conn, `SELECT patient_ids FROM query_history`);
  const queryHistory: Set<string>[] = saved.map((r) => new Set(JSON.parse(r.patient_ids) as string[]));

  const recordCohort = async (cohort: Set<string>) => {
    const isExactRepeat = queryHistory.some(
      (prev) => prev.size === cohort.size && [...cohort].every((id) => prev.has(id))
    );
    if (!isExactRepeat) {
      queryHistory.push(cohort);
      const serialized = JSON.stringify([...cohort]);
      await conn.run(`INSERT INTO query_history VALUES (${quote(serialized)});`);
    }
  };

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.get("/api/rejected", async (_req, res) => {
    const rows = await queryAll<{ phase: string; table_name: string; reason: string; count: string }>(
      conn,
      `SELECT phase, table_name, reason, count(*) AS count
       FROM rejected_rows GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`
    );
    const summary = rows.map((r) => {
      const n = Number(r.count);
      return {
        phase: r.phase,
        table_name: r.table_name,
        reason: r.reason,
        count: n < MIN_COUNT ? `<${MIN_COUNT} (suppressed)` : n,
      };
    });
    res.json({ summary });
  });

  app.get("/api/receipt", async (_req, res) => {
    const rows = await queryAll<{ receipt_json: string }>(
      conn,
      `SELECT receipt_json FROM pipeline_receipt LIMIT 1`
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: "No pipeline receipt found. Run pipeline first." });
    }
    const receipt = JSON.parse(rows[0].receipt_json);
    if (typeof receipt?.result?.count === "number" && receipt.result.count < MIN_COUNT) {
      receipt.result = { suppressed: true, threshold: MIN_COUNT };
    }
    return res.json(receipt);
  });

  app.get("/api/research", async (_req, res) => {
    const rows = await queryAll<{ patient_id: string }>(
      conn,
      `
      WITH first_metformin AS (
        SELECT patient_id, MIN(start_date) AS first_met_date
        FROM private_medications
        WHERE generic_name LIKE '%metformin%'
        GROUP BY patient_id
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
      SELECT p.patient_id
      FROM private_patients p
      JOIN first_metformin fm ON fm.patient_id = p.patient_id
      JOIN diabetic_patients d ON d.patient_id = p.patient_id
      JOIN elevated_hba1c h ON h.patient_id = p.patient_id
      WHERE COALESCE(p.is_adult_at_first_metformin, fm.first_met_date >= (p.birth_date + INTERVAL 18 YEAR));
      `
    );
    return suppressOrSend(res, new Set(rows.map((r) => r.patient_id)), queryHistory, recordCohort, {
      question:
        "Patients aged >= 18 at first metformin with type 2 diabetes and HbA1c > 5.7% after first metformin date",
    });
  });

  app.get("/api/count/condition", async (req, res) => {
    const code = String(req.query.code ?? "").trim();
    const desc = String(req.query.description ?? "").trim().toLowerCase();
    if (!code && !desc) {
      return res.status(400).json({ error: "Provide ?code= or ?description=" });
    }
    const where = code
      ? `code = ${quote(code)}`
      : `lower(description) LIKE ${quote(`%${desc}%`)}`;
    const rows = await queryAll<{ patient_id: string }>(
      conn,
      `SELECT DISTINCT patient_id FROM private_conditions WHERE ${where}`
    );
    return suppressOrSend(res, new Set(rows.map((r) => r.patient_id)), queryHistory, recordCohort, {
      filter: code ? { code } : { description: desc },
    });
  });

  app.get("/api/count/drug", async (req, res) => {
    const name = String(req.query.name ?? "").trim().toLowerCase();
    if (!name) return res.status(400).json({ error: "Provide ?name=" });
    const rows = await queryAll<{ patient_id: string }>(
      conn,
      `SELECT DISTINCT patient_id FROM private_medications
       WHERE generic_name LIKE ${quote(`%${name}%`)}`
    );
    return suppressOrSend(res, new Set(rows.map((r) => r.patient_id)), queryHistory, recordCohort, {
      filter: { drug: name },
    });
  });

  app.get("/api/count/lab", async (req, res) => {
    const code = String(req.query.code ?? "").trim();
    if (!code) return res.status(400).json({ error: "Provide ?code=" });
    const clauses = [`code = ${quote(code)}`];
    if (req.query.gt !== undefined && req.query.gt !== "") {
      const gt = Number(req.query.gt);
      if (Number.isNaN(gt)) return res.status(400).json({ error: "Invalid gt number" });
      clauses.push(`numeric_value > ${gt}`);
    }
    if (req.query.lt !== undefined && req.query.lt !== "") {
      const lt = Number(req.query.lt);
      if (Number.isNaN(lt)) return res.status(400).json({ error: "Invalid lt number" });
      clauses.push(`numeric_value < ${lt}`);
    }
    const rows = await queryAll<{ patient_id: string }>(
      conn,
      `SELECT DISTINCT patient_id FROM private_observations WHERE ${clauses.join(" AND ")}`
    );
    return suppressOrSend(res, new Set(rows.map((r) => r.patient_id)), queryHistory, recordCohort, {
      filter: { code, gt: req.query.gt, lt: req.query.lt },
    });
  });

  app.get("/", (_req, res) => {
    res.type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Mini Clinical Data Platform — Aggregate Query Console</title>
  <style>
    :root { color-scheme: light; }
    body { font-family: system-ui, -apple-system, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 2rem; line-height: 1.5; }
    main { max-width: 760px; margin: 0 auto; }
    h1 { font-size: 1.75rem; margin-bottom: 0.25rem; }
    .subtitle { color: #334155; margin-top: 0; margin-bottom: 1.5rem; }
    section { background: #ffffff; border: 1px solid #cbd5e1; border-radius: 8px; padding: 1.25rem; margin-bottom: 1.25rem; }
    h2 { font-size: 1.125rem; margin-top: 0; }
    label { display: block; font-weight: 600; margin-bottom: 0.25rem; }
    input, select { padding: 0.5rem 0.65rem; border: 1px solid #64748b; border-radius: 6px; font-size: 1rem; min-height: 44px; box-sizing: border-box; width: 100%; max-width: 320px; }
    button { background: #1d4ed8; color: #ffffff; border: none; border-radius: 6px; padding: 0.65rem 1.1rem; font-size: 1rem; font-weight: 600; cursor: pointer; min-height: 44px; margin-top: 0.75rem; }
    button:hover { background: #1e40af; }
    button:focus-visible, input:focus-visible, select:focus-visible { outline: 3px solid #f59e0b; outline-offset: 2px; }
    .row { display: flex; flex-wrap: wrap; gap: 1rem; align-items: flex-end; }
    pre { background: #0f172a; color: #f8fafc; padding: 1rem; border-radius: 6px; overflow-x: auto; font-size: 0.9rem; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>Mini Clinical Data Platform</h1>
      <p class="subtitle">Privacy-preserving aggregate counts only. Counts under 10 are automatically refused.</p>
    </header>

    <section aria-labelledby="research-heading">
      <h2 id="research-heading">Research Question</h2>
      <p>Patients aged 18+ when starting metformin, with type 2 diabetes (44054006), and HbA1c &gt; 5.7% after first metformin date.</p>
      <button type="button" id="btn-research">Run Research Query</button>
    </section>

    <section aria-labelledby="query-heading">
      <h2 id="query-heading">Aggregate Query Builder</h2>
      <form id="query-form">
        <div class="row">
          <div>
            <label for="query-type">Query Type</label>
            <select id="query-type" name="type">
              <option value="condition">Condition (SNOMED code)</option>
              <option value="drug">Drug (generic name)</option>
              <option value="lab">Lab (LOINC code)</option>
            </select>
          </div>
          <div>
            <label for="query-value">Code or Name</label>
            <input id="query-value" name="value" type="text" value="44054006" required />
          </div>
          <div>
            <label for="query-gt">Min Numeric Value (optional, labs)</label>
            <input id="query-gt" name="gt" type="number" step="any" placeholder="e.g. 5.7" />
          </div>
        </div>
        <button type="submit">Run Aggregate Count</button>
      </form>
    </section>

    <section aria-labelledby="output-heading">
      <h2 id="output-heading">Result</h2>
      <pre id="output" aria-live="polite">Ready. Select a query above.</pre>
    </section>
  </main>

  <script>
    const out = document.getElementById("output");
    async function show(url) {
      out.textContent = "Loading...";
      const res = await fetch(url);
      const data = await res.json();
      out.textContent = JSON.stringify({ status: res.status, ...data }, null, 2);
    }
    document.getElementById("btn-research").addEventListener("click", () => show("/api/research"));
    document.getElementById("query-form").addEventListener("submit", (e) => {
      e.preventDefault();
      const type = document.getElementById("query-type").value;
      const val = encodeURIComponent(document.getElementById("query-value").value.trim());
      const gt = document.getElementById("query-gt").value.trim();
      if (type === "condition") show("/api/count/condition?code=" + val);
      else if (type === "drug") show("/api/count/drug?name=" + val);
      else show("/api/count/lab?code=" + val + (gt ? "&gt=" + encodeURIComponent(gt) : ""));
    });
  </script>
</body>
</html>`);
  });

  return app;
}

if (import.meta.url === `file:///${process.argv[1].replaceAll("\\", "/")}`) {
  const { values } = parseArgs({
    options: {
      db: { type: "string", default: "research.duckdb" },
      port: { type: "string", default: "3000" },
    },
  });
  const app = await createApp(values.db);
  const port = Number(values.port);
  app.listen(port, () => {
    console.log(`Query API listening on http://localhost:${port}`);
  });
}
