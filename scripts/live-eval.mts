import { readFileSync } from "node:fs";
import { resolve } from "node:path";

interface DatasetCase {
  testCase: {
    id: string;
    dimension: "timing" | "recovery" | "grounded";
    prompt: string;
  };
}

const baseUrl = process.env.VOXEN_BASE_URL ?? "http://localhost:3000";
const accessCode = process.env.VOXEN_ACCESS_CODE ?? "";
const attempts = Number(process.env.LIVE_EVAL_ATTEMPTS ?? "1");
const datasetPath =
  process.env.LIVE_EVAL_DATASET ??
  resolve(process.cwd(), "evals/dataset.json");
const dataset = JSON.parse(readFileSync(datasetPath, "utf8")) as DatasetCase[];

if (!process.env.OPENAI_API_KEY && !process.env.LIVE_EVAL_ALLOW_NO_SERVER_KEY) {
  console.log("OPENAI_API_KEY is not set; scheduled live eval is skipped.");
  process.exit(0);
}

let failures = 0;
for (const entry of dataset) {
  const testCase = entry.testCase;
  for (let index = 0; index < attempts; index += 1) {
    const attemptId = `live-${new Date().toISOString()}-${index + 1}`;
    const startedAt = Date.now();
    try {
      const response = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(accessCode ? { "x-access-code": accessCode } : {}),
          "x-eval-case-id": testCase.id,
          "x-eval-attempt-id": attemptId.slice(0, 64),
          "x-eval-dimension": testCase.dimension,
        },
        body: JSON.stringify({
          session_id: `live-eval-${testCase.id}-${index}-${Date.now()}`.slice(0, 64),
          message: testCase.prompt,
          speak: false,
        }),
        signal: AbortSignal.timeout(120_000),
      });
      await response.text();
      console.log(
        `[live-eval] case=${testCase.id} attempt=${index + 1} status=${response.status} latencyMs=${Date.now() - startedAt}`,
      );
      if (!response.ok) failures += 1;
    } catch (err) {
      failures += 1;
      console.error(
        `[live-eval] case=${testCase.id} attempt=${index + 1} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

if (failures > 0) {
  console.error(`[live-eval] ${failures} request(s) failed.`);
  process.exit(1);
}
console.log("[live-eval] labeled traces sent.");
