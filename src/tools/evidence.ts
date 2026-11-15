import { createHash } from "node:crypto";
import {
  MAX_PROVENANCE_PATH_BYTES,
  MAX_PROVENANCE_TOOL_EVIDENCE,
  MAX_PROVENANCE_TOOL_NAME_LENGTH,
  isSafeEvidenceSymbol,
  isSafeRepoRelativePath,
} from "../provenance.ts";
import type { ToolEvidence, ToolTarget } from "../runner/runner.ts";

const DETAIL_RUN_BYTES = 4_096;
const TOOL_TARGET_LIMIT = 512;
const names: Record<string, string> = { read_file: "read", edit_file: "edit" };

type Detail = { path?: unknown; symbol?: unknown };

export class EvidenceRecorder {
  private readonly recorded: ToolEvidence[] = [];
  private readonly targets: ToolTarget[] = [];
  private detailBytes = 0;
  private didTruncate = false;
  private targetsTruncated = false;

  get entries(): readonly ToolEvidence[] {
    return this.recorded;
  }

  get toolTargets(): readonly ToolTarget[] {
    return this.targets;
  }

  get toolTargetsTruncated(): boolean {
    return this.targetsTruncated;
  }

  get truncated(): boolean {
    return this.didTruncate;
  }

  record(name: string, input: unknown, status: ToolEvidence["status"], detail?: Detail): ToolEvidence {
    const normalized = normalizeName(name);
    const target = toolTarget(normalized, input, detail);
    if (target) {
      if (this.targets.length < TOOL_TARGET_LIMIT) this.targets.push(target);
      else this.targetsTruncated = true;
    }
    const serialized = stableJson(input);
    const evidence: ToolEvidence = {
      name: normalized,
      status,
      input_bytes: Buffer.byteLength(serialized),
      input_sha256: createHash("sha256").update(serialized).digest("hex"),
      ...safeDetail(normalized, input, detail, DETAIL_RUN_BYTES - this.detailBytes),
    };
    if (this.recorded.length < MAX_PROVENANCE_TOOL_EVIDENCE) {
      this.recorded.push(evidence);
      this.detailBytes += Object.values(evidence.input ?? {}).reduce(
        (total, value) => total + Buffer.byteLength(value),
        0,
      );
      if (this.detailBytes >= DETAIL_RUN_BYTES) this.didTruncate = true;
    } else this.didTruncate = true;
    return evidence;
  }
}

function normalizeName(name: string): string {
  const normalized = names[name] ?? name;
  if (!/^[a-z][a-z0-9_.:-]*$/.test(normalized) || normalized.length > MAX_PROVENANCE_TOOL_NAME_LENGTH)
    throw new Error("invalid tool evidence name");
  return normalized;
}

function toolTarget(name: string, value: unknown, detail?: Detail): ToolTarget | undefined {
  const search = name === "grep" || name.endsWith("_ctx_search");
  const impact = name.endsWith("gitnexus_impact");
  const context = name.endsWith("gitnexus_context");
  if (name !== "read" && name !== "edit" && !search && !impact && !context) return;
  if (!record(value)) return { name };
  const path =
    detail?.path ??
    (name === "read" || name === "edit"
      ? value.path
      : search
        ? value.path
        : context
          ? value.file
          : undefined);
  const symbol =
    detail?.symbol ??
    (search ? value.pattern : impact ? (value.target ?? value.symbol) : context ? value.name : undefined);
  return {
    name,
    ...(isSafeRepoRelativePath(path) ? { path } : {}),
    ...(isSafeEvidenceSymbol(symbol) ? { symbol } : {}),
  };
}

function safeDetail(
  name: string,
  input: unknown,
  detail: Detail | undefined,
  remaining: number,
): Pick<ToolEvidence, "input" | "input_omitted"> {
  if (!record(input)) return { input_omitted: true };
  const target = toolTarget(name, input, detail);
  const values: Record<string, string> = {};
  let available = Math.max(0, remaining);
  if (target?.path && Buffer.byteLength(target.path) <= Math.min(MAX_PROVENANCE_PATH_BYTES, available)) {
    values.path = target.path;
    available -= Buffer.byteLength(target.path);
  }
  if (target?.symbol && Buffer.byteLength(target.symbol) <= Math.min(128, available))
    values.symbol = target.symbol;
  return Object.keys(values).length
    ? {
        input: values,
        ...(Object.keys(input).length > Object.keys(values).length ? { input_omitted: true } : {}),
      }
    : { input_omitted: true };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
}
