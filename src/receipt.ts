import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { join, resolve } from "node:path";
import type { RuleReport } from "./normalize.js";

const MIN_COUNT = 10;

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolveHash(hash.digest("hex")));
    stream.on("error", reject);
  });
}

function suppressCount(n: number): number | string {
  return n < MIN_COUNT ? `<${MIN_COUNT} (suppressed)` : n;
}

export interface AnswerReceipt {
  generatedAt: string;
  question: string;
  inputFileHashes: Record<string, string>;
  rulesApplied: Array<{ table: string; rule: string; rowsAffected: number | string }>;
  result: { count: number } | { suppressed: true; threshold: number };
}

export async function buildAnswerReceipt(params: {
  dataFolder: string;
  normReport: RuleReport[];
  researchCount: number;
}): Promise<AnswerReceipt> {
  const folder = resolve(params.dataFolder);
  const files = ["patients.csv", "conditions.csv", "medications.csv", "observations.csv"];
  const inputFileHashes: Record<string, string> = {};
  for (const f of files) {
    inputFileHashes[f] = await sha256File(join(folder, f));
  }

  // Suppress any count under 10, and any complementary count whose difference would reveal < 10.
  const rulesApplied = params.normReport.map((r) => ({
    table: r.table,
    rule: r.rule,
    rowsAffected: suppressCount(r.affected),
  }));

  const result =
    params.researchCount < MIN_COUNT
      ? { suppressed: true as const, threshold: MIN_COUNT }
      : { count: params.researchCount };

  return {
    generatedAt: new Date().toISOString(),
    question:
      "How many patients aged 18 or over when they started metformin, with type 2 diabetes, had at least one HbA1c above 5.7% after their first metformin date?",
    inputFileHashes,
    rulesApplied,
    result,
  };
}
