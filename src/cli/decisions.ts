import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { LayaOnnxDecisionClient } from "../runner/decision-onnx.ts";
import { setupLayaBundle, verifyLayaBundle } from "../runner/laya-bundle.ts";
import { COMPILED_ONNX_UNSUPPORTED, isCompiledBinary } from "../runner/optional-module.ts";
import { type DecisionQuestionId, StateDb } from "../state/db.ts";

export const decisionQuestionIds = ["gate", "second_sample", "verify_prefilter", "reply"] as const;

export function parseDecisionQuestion(value: string): DecisionQuestionId {
  if ((decisionQuestionIds as readonly string[]).includes(value)) return value as DecisionQuestionId;
  throw new Error(`--question must be one of: ${decisionQuestionIds.join(", ")}`);
}

export function parseDecisionSince(value: string): string {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (date) {
    validateDate(date[1] ?? "", date[2] ?? "", date[3] ?? "");
    return `${value}T00:00:00.000Z`;
  }
  const timestamp = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!timestamp) throw new Error("--since must be an ISO date or timestamp with Z or an explicit offset");
  validateDate(timestamp[1] ?? "", timestamp[2] ?? "", timestamp[3] ?? "");
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new Error("--since must be a valid ISO date or timestamp");
  return new Date(parsed).toISOString();
}

export async function runDecisionsSetupCommand(input: {
  backend: string;
  from: string;
  modelDir: string;
  stdout?: (text: string) => void;
  compiled?: boolean;
}): Promise<{ exitCode: number; model?: string; latency_ms?: number }> {
  if (input.backend !== "laya-onnx") throw new Error("--backend must be laya-onnx");
  if (input.compiled ?? isCompiledBinary()) throw new Error(COMPILED_ONNX_UNSUPPORTED);
  if (!input.from) throw new Error("--from is required");
  const sourceDir = await realpath(input.from);
  const provenance = await readLayaProvenance(sourceDir);
  let latency_ms = 0;
  const bundle = await setupLayaBundle(
    sourceDir,
    input.modelDir,
    { ...provenance, source_dir: sourceDir },
    async (temp) => {
      const client = new LayaOnnxDecisionClient({
        modelDir: temp.dir,
        verifyBundle: () => verifyLayaBundle(temp.dir),
      });
      try {
        const result = await client.decide(
          { files: [] },
          {
            smoke: {
              type: "noul",
              instructions: "Return whether this fixed empty decision payload needs review.",
            },
          },
        );
        if (!result?.answers.smoke) throw new Error("Laya smoke test returned no valid answer");
        latency_ms = result.latency_ms;
      } finally {
        await client.close();
      }
    },
  );
  input.stdout?.(
    `source=${sourceDir}; exporter_commit=${provenance.exporter_commit}; revision=${provenance.revision}`,
  );
  input.stdout?.(
    `verified=yes; model=${bundle.model_id}; max_len=${bundle.max_len}; smoke_latency_ms=${latency_ms}`,
  );
  return { exitCode: 0, model: bundle.model_id, latency_ms };
}

export async function runDecisionsExportCommand(input: {
  question: DecisionQuestionId;
  since?: string;
  stdout?: (text: string) => void;
  state?: StateDb;
}): Promise<{ exitCode: number; rows: number }> {
  const state = input.state ?? (await StateDb.open());
  try {
    const rows = state.listResolvedDecisionExport({
      question: input.question,
      ...(input.since ? { since: input.since } : {}),
    });
    for (const row of rows)
      input.stdout?.(JSON.stringify({ state: row.state, label: row.label, label_source: row.label_source }));
    return { exitCode: 0, rows: rows.length };
  } finally {
    if (!input.state) state.close();
  }
}

async function readLayaProvenance(sourceDir: string): Promise<{ exporter_commit: string; revision: string }> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(join(sourceDir, "manifest.json"), "utf8"));
  } catch {
    throw new Error("local Laya source requires manifest.json with exporter commit and model revision");
  }
  const record = isRecord(manifest) ? manifest : undefined;
  const exporter = record && isRecord(record.exporter) ? record.exporter : undefined;
  const checkpoint = record && isRecord(record.checkpoint) ? record.checkpoint : undefined;
  const exporter_commit = exporter?.revision ?? record?.exporter_commit;
  const revision = checkpoint?.revision ?? record?.revision;
  if (!isRevision(exporter_commit) || !isRevision(revision))
    throw new Error("local Laya source manifest requires usable exporter commit and model revision");
  return { exporter_commit, revision };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRevision(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{7,64}$/.test(value);
}

function validateDate(year: string, month: string, day: string) {
  const value = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    value.getUTCFullYear() !== Number(year) ||
    value.getUTCMonth() !== Number(month) - 1 ||
    value.getUTCDate() !== Number(day)
  )
    throw new Error("--since must contain a valid calendar date");
}
