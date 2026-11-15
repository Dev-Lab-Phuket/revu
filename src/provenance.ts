import { isAbsolute, relative, resolve } from "node:path";
import { isRepoRelativePath } from "./path.ts";
import type { ReviewerTaskProvenance } from "./types.ts";

export const MAX_REVIEWER_ATTEMPTS = 2;
export const MAX_PROVENANCE_SESSION_LENGTH = 256;
export const MAX_PROVENANCE_METADATA_LENGTH = 255;
export const MAX_PROVENANCE_PATH_BYTES = 1024;
export const MAX_PROVENANCE_TOOL_NAME_LENGTH = 128;
export const MAX_PROVENANCE_LOCATION_RANGES = 128;
export const MAX_PROVENANCE_TOOL_EVIDENCE = 20;
export const MAX_PROVENANCE_BYTES = 64 * 1024;

const HEX_64 = /^[a-f0-9]{64}$/;
const PURPOSES = new Set(["initial", "format_repair"]);
const OUTCOMES = new Set(["success", "invalid_response", "timeout", "cancelled", "error"]);
const STATUSES = new Set(["completed", "error"]);
const EVIDENCE_SYMBOL = /^[A-Za-z_$][\w$.#:]*$/;

export function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function containsControl(value: string): boolean {
  return [...value].some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

export function isSafeEndpointAlias(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,255}$/.test(value);
}

export function safeMetadataString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PROVENANCE_METADATA_LENGTH &&
    !containsControl(value)
  );
}

export function isSafeRepoRelativePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value) <= MAX_PROVENANCE_PATH_BYTES &&
    !containsControl(value) &&
    !value.includes("\\") &&
    !/^[a-z][a-z0-9+.-]*:/i.test(value) &&
    isRepoRelativePath(value)
  );
}

export function normalizeProvenanceRepoPath(value: unknown, cwd: string): string | undefined {
  if (typeof value !== "string" || !value || containsControl(value) || value.includes("\\")) return;
  if (!isAbsolute(value)) return isSafeRepoRelativePath(value) ? value.replace(/^\.\//, "") : undefined;
  const path = relative(resolve(cwd), resolve(value));
  return isSafeRepoRelativePath(path) ? path : undefined;
}

export function isSafeEvidenceSymbol(value: unknown): value is string {
  return typeof value === "string" && Buffer.byteLength(value) <= 128 && EVIDENCE_SYMBOL.test(value);
}

function usage(value: unknown): boolean {
  return (
    record(value) &&
    exact(value, [
      "input",
      "cache_read",
      "cache_write",
      "output",
      "reasoning",
      "turns",
      "first_turn_cache_read",
    ]) &&
    ["input", "cache_read", "cache_write", "output", "reasoning", "turns"].every((key) =>
      isSafeNonNegativeInteger(value[key]),
    ) &&
    (value.first_turn_cache_read === undefined || isSafeNonNegativeInteger(value.first_turn_cache_read))
  );
}

function digest(value: unknown): boolean {
  return (
    record(value) &&
    exact(value, ["bytes", "sha256"]) &&
    isSafeNonNegativeInteger(value.bytes) &&
    typeof value.sha256 === "string" &&
    HEX_64.test(value.sha256)
  );
}

function range(value: unknown): boolean {
  return (
    record(value) &&
    exact(value, ["start", "end"]) &&
    isSafeNonNegativeInteger(value.start) &&
    value.start > 0 &&
    isSafeNonNegativeInteger(value.end) &&
    value.end >= value.start
  );
}

export function validateReviewerTaskProvenance(value: ReviewerTaskProvenance | undefined): void {
  if (value === undefined) return;
  if (!record(value) || !exact(value, ["location", "attempts"])) {
    throw new Error("invalid provenance");
  }
  if (value.location !== undefined) {
    const location = value.location as unknown as Record<string, unknown>;
    if (
      !record(location) ||
      !exact(location, ["file", "ranges", "ranges_truncated", "owned_added", "owned_added_truncated"]) ||
      !isSafeRepoRelativePath(location.file) ||
      !Array.isArray(location.ranges) ||
      !Array.isArray(location.owned_added) ||
      location.ranges.length > MAX_PROVENANCE_LOCATION_RANGES ||
      location.owned_added.length > MAX_PROVENANCE_LOCATION_RANGES ||
      !location.ranges.every(range) ||
      !location.owned_added.every(range) ||
      (location.ranges_truncated !== undefined && typeof location.ranges_truncated !== "boolean") ||
      (location.owned_added_truncated !== undefined && typeof location.owned_added_truncated !== "boolean")
    )
      throw new Error("invalid provenance location");
  }
  if (value.attempts !== undefined) {
    if (!Array.isArray(value.attempts) || value.attempts.length > MAX_REVIEWER_ATTEMPTS)
      throw new Error("invalid provenance attempts");
    let ordinal = 0;
    for (const attempt of value.attempts) {
      const item = attempt as unknown as Record<string, unknown>;
      if (
        !record(item) ||
        !exact(item, [
          "ordinal",
          "purpose",
          "outcome",
          "usage",
          "usage_complete",
          "usage_detail_complete",
          "session_id",
          "application_prompt",
          "first_step_usage",
          "tool_evidence",
          "tool_evidence_truncated",
          "backend",
          "endpoint",
          "provider",
          "billing",
          "fallback_from",
          "cost_reported",
          "variant_ignored",
          "effective_effort",
          "variant_downgraded",
        ]) ||
        !isSafeNonNegativeInteger(item.ordinal) ||
        item.ordinal !== ++ordinal ||
        item.ordinal > MAX_REVIEWER_ATTEMPTS ||
        !PURPOSES.has(item.purpose as string) ||
        !OUTCOMES.has(item.outcome as string) ||
        typeof item.usage_complete !== "boolean" ||
        (item.usage_detail_complete !== undefined && typeof item.usage_detail_complete !== "boolean") ||
        (item.session_id !== undefined &&
          item.session_id !== null &&
          (typeof item.session_id !== "string" ||
            !item.session_id ||
            item.session_id.length > MAX_PROVENANCE_SESSION_LENGTH)) ||
        (item.usage !== undefined && !usage(item.usage)) ||
        (item.first_step_usage !== undefined && !usage(item.first_step_usage)) ||
        (item.application_prompt !== undefined && !digest(item.application_prompt)) ||
        (item.tool_evidence_truncated !== undefined && typeof item.tool_evidence_truncated !== "boolean") ||
        (item.backend !== undefined && !safeMetadataString(item.backend)) ||
        (item.endpoint !== undefined && !safeMetadataString(item.endpoint)) ||
        (item.provider !== undefined && !safeMetadataString(item.provider)) ||
        (item.billing !== undefined && !["api", "subscription"].includes(item.billing as string)) ||
        (item.fallback_from !== undefined && !isSafeEndpointAlias(item.fallback_from)) ||
        (item.cost_reported !== undefined &&
          (typeof item.cost_reported !== "number" ||
            !Number.isFinite(item.cost_reported) ||
            item.cost_reported < 0)) ||
        (item.effective_effort !== undefined &&
          !["low", "medium", "high"].includes(item.effective_effort as string)) ||
        (item.variant_downgraded !== undefined && typeof item.variant_downgraded !== "boolean") ||
        (item.variant_ignored !== undefined && typeof item.variant_ignored !== "boolean")
      )
        throw new Error("invalid provenance attempt");
      if (
        item.tool_evidence !== undefined &&
        (!Array.isArray(item.tool_evidence) ||
          item.tool_evidence.length > MAX_PROVENANCE_TOOL_EVIDENCE ||
          item.tool_evidence.some((tool) => !isValidToolEvidence(tool)))
      )
        throw new Error("invalid provenance tool");
    }
  }
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_PROVENANCE_BYTES)
    throw new Error("provenance too large");
}

export function isValidToolEvidence(value: unknown): boolean {
  if (
    !record(value) ||
    !exact(value, [
      "name",
      "status",
      "input_bytes",
      "input_sha256",
      "input",
      "input_omitted",
      "input_truncated",
    ]) ||
    typeof value.name !== "string" ||
    !/^[a-z][a-z0-9_.:-]*$/.test(value.name) ||
    value.name.length > MAX_PROVENANCE_TOOL_NAME_LENGTH ||
    !STATUSES.has(value.status as string) ||
    !isSafeNonNegativeInteger(value.input_bytes) ||
    typeof value.input_sha256 !== "string" ||
    !HEX_64.test(value.input_sha256) ||
    (value.input_omitted !== undefined && typeof value.input_omitted !== "boolean") ||
    (value.input_truncated !== undefined && typeof value.input_truncated !== "boolean")
  )
    return false;
  return (
    value.input === undefined ||
    (record(value.input) &&
      exact(value.input, ["path", "symbol"]) &&
      (value.input.path === undefined || isSafeRepoRelativePath(value.input.path)) &&
      (value.input.symbol === undefined || isSafeEvidenceSymbol(value.input.symbol)))
  );
}
