import picomatch from "picomatch";
import { type Config, type ProfileConfig, type RepoConfig, effectiveReviewTests } from "./config.ts";
import type { EffectiveProfile, ReviewInput, Reviewer, ReviewerSamples, RiskReport } from "./types.ts";

/** Custom and legacy profiles have no implicit strength ordering. */
export function isStrongerProfile(
  requested: string | undefined,
  reviewed: string | null | undefined,
): boolean {
  const strengths: Record<string, number> = { triage: 0, quick: 1, standard: 2, scan: 2, deep: 3 };
  const next = strengths[requested ?? ""];
  const previous = strengths[reviewed ?? ""];
  return next !== undefined && previous !== undefined && next > previous;
}

export const STANDARD_PROFILE: ProfileConfig = {
  reviewers: ["correctness", "guidelines"],
  samples: 1,
  chunk_max_files: 12,
  chunk_max_lines: 800,
  max_tool_reads: 25,
  verifier_effort: "low",
  correctness_model: "correctness",
  verify: true,
};

export const DEEP_PROFILE: ProfileConfig = {
  reviewers: ["correctness", "guidelines", "security"],
  samples: { correctness: 2, guidelines: 1, security: 1 },
  chunk_max_files: 6,
  chunk_max_lines: 400,
  max_tool_reads: 50,
  verifier_effort: "medium",
  correctness_model: "correctness",
  verify: true,
};

export const QUICK_PROFILE: ProfileConfig = {
  reviewers: ["correctness"],
  samples: 1,
  chunk_max_files: 30,
  chunk_max_lines: 2500,
  max_tool_reads: 8,
  verifier_effort: "low",
  correctness_model: "correctness_tests",
  verify: true,
};

export const TRIAGE_PROFILE: ProfileConfig = {
  reviewers: ["correctness"],
  samples: 1,
  chunk_max_files: 30,
  chunk_max_lines: 2500,
  max_tool_reads: 0,
  verifier_effort: "low",
  correctness_model: "correctness_tests",
  verify: false,
};

export const SCAN_PROFILE: ProfileConfig = { ...STANDARD_PROFILE };

type OverrideKey = "samples" | "chunk_max_files" | "chunk_max_lines" | "max_tool_reads" | "reviewers";
export interface ResolveProfileInput {
  config: Config;
  repo?: RepoConfig | undefined;
  cliProfile?: string | undefined;
  risk?: RiskReport | undefined;
  provider?: string | undefined;
  explicitReviewOverrides?: Iterable<OverrideKey> | undefined;
  input?: Pick<ReviewInput, "changed_files" | "hunks"> | undefined;
  automatic?: boolean | undefined;
  securityFiles?: string[] | undefined;
  ladder?: boolean | undefined;
}

export function explicitReviewOverrides(raw: unknown): Set<OverrideKey> {
  const review = raw && typeof raw === "object" ? (raw as { review?: unknown }).review : undefined;
  if (!review || typeof review !== "object") return new Set();
  const r = review as Record<string, unknown>;
  return new Set(
    (
      ["samples", "chunk_max_files", "chunk_max_lines", "max_tool_reads", "reviewers"] as OverrideKey[]
    ).filter((key) => Object.hasOwn(r, key)),
  );
}

export function resolveProfile(input: ResolveProfileInput): EffectiveProfile {
  const risk = input.risk;
  const highRisk = risk?.entries.filter((entry) => entry.priority === "high").length ?? 0;
  const qualifying =
    risk?.entries.filter(
      (entry) =>
        entry.priority === "high" &&
        ((entry.fan_in >= 0 && entry.fan_in >= input.config.review.escalate_fan_in) ||
          entry.flows.length >= 3),
    ) ?? [];
  const hasFanIn = qualifying.some(
    (entry) => entry.fan_in >= 0 && entry.fan_in >= input.config.review.escalate_fan_in,
  );
  const hasFlows = qualifying.some((entry) => entry.flows.length >= 3);
  const size = input.input ? reviewInputSize(input.input) : undefined;
  const tooLarge =
    size !== undefined &&
    (size.files > input.config.review.escalate_max_files ||
      size.diffLines > input.config.review.escalate_max_diff_lines);
  const riskEligible =
    input.config.review.escalate_on_risk && risk?.status === "ok" && qualifying.length > 0 && !tooLarge;
  const base = input.cliProfile
    ? input.cliProfile
    : (input.repo?.profile ??
      (input.config.review_profile_explicit
        ? input.config.review.profile
        : input.automatic
          ? "quick"
          : input.config.review.profile));
  const security = input.cliProfile
    ? undefined
    : matchingSecurityPath(input.repo?.security_paths ?? [], input.securityFiles ?? []);
  const securityOversized = !!security && tooLarge && base !== "deep";
  const securityOversizedRaise = securityOversized && (base === "quick" || base === "triage");
  const securityDeep = !!security && !tooLarge && base !== "deep";
  const riskDeep = !input.ladder && riskEligible;
  const riskStandard = input.ladder && riskEligible && (base === "quick" || base === "triage");
  const selected = input.cliProfile
    ? input.cliProfile
    : securityDeep || riskDeep
      ? "deep"
      : securityOversizedRaise || riskStandard
        ? "standard"
        : base;
  const source: EffectiveProfile["source"] = input.cliProfile
    ? "cli"
    : securityDeep
      ? "security"
      : riskDeep || riskStandard
        ? "risk"
        : securityOversized
          ? "security"
          : input.repo?.profile
            ? "repo"
            : input.automatic && !input.config.review_profile_explicit
              ? "poll"
              : "global";
  const riskCouldChange =
    !input.cliProfile && (!input.ladder ? base !== "deep" : base === "quick" || base === "triage");
  const evidence = hasFanIn
    ? hasFlows
      ? `fan_in >= ${input.config.review.escalate_fan_in} or >= 3 flows`
      : `fan_in >= ${input.config.review.escalate_fan_in}`
    : ">= 3 flows";
  const entries = `${qualifying.length} ${qualifying.length === 1 ? "entry" : "entries"}`;
  const baseProfile = profile(input.config, selected);
  const overrides = new Set(input.explicitReviewOverrides ?? input.config.review_explicit_overrides);
  const profileOverrides = new Set(input.config.profile_explicit_overrides[selected] ?? []);
  const review = input.config.review;
  let reason: string;
  if (source === "security") {
    reason = securityOversized
      ? `security deep skipped: diff too large (${size?.files ?? 0} files / ${size?.diffLines ?? 0} lines)`
      : `security path: ${(security?.pattern ?? "").slice(0, 120)} (${security?.files ?? 0} files)`;
  } else if (source === "risk") {
    reason = `escalated by risk: ${entries} with ${evidence}`;
  } else if (
    !input.ladder &&
    !input.cliProfile &&
    tooLarge &&
    qualifying.length > 0 &&
    risk?.status === "ok" &&
    input.config.review.escalate_on_risk
  ) {
    reason = `deep skipped: diff too large (${size?.files ?? 0} files / ${size?.diffLines ?? 0} lines)`;
  } else if (riskCouldChange && input.config.review.escalate_on_risk && risk && risk.status !== "ok") {
    reason = `escalation: not eligible (risk ${risk.status}, provider ${input.provider ?? "unknown"})`;
  } else if (source === "poll") {
    reason = "automatic default: quick";
  } else {
    reason = `selected by ${source}: ${selected}; high risk entries: ${highRisk}`;
  }
  const reviewers = (
    overrides.has("reviewers") && review.reviewers ? review.reviewers : baseProfile.reviewers
  ) as Reviewer[];
  const sampleValue =
    overrides.has("samples") && review.samples !== undefined ? review.samples : baseProfile.samples;
  const reviewerKeys: Reviewer[] = [
    "correctness",
    "guidelines",
    "security",
    ...(reviewers.includes("maintainability") ? ["maintainability" as const] : []),
  ];
  return {
    name: selected,
    source,
    reason,
    reviewers,
    samples: normalizeSamples(sampleValue, reviewers.includes("maintainability")),
    samples_explicit: overrides.has("samples") || profileOverrides.has("samples"),
    chunk_max_files:
      overrides.has("chunk_max_files") && review.chunk_max_files !== undefined
        ? review.chunk_max_files
        : baseProfile.chunk_max_files,
    chunk_max_lines:
      overrides.has("chunk_max_lines") && review.chunk_max_lines !== undefined
        ? review.chunk_max_lines
        : baseProfile.chunk_max_lines,
    max_tool_reads:
      overrides.has("max_tool_reads") && review.max_tool_reads !== undefined
        ? review.max_tool_reads
        : baseProfile.max_tool_reads,
    max_tool_reads_explicit: overrides.has("max_tool_reads") || profileOverrides.has("max_tool_reads"),
    verifier_effort: baseProfile.verifier_effort,
    correctness_model: baseProfile.correctness_model,
    verify: baseProfile.verify,
    max_parallel: review.max_parallel,
    review_tests: effectiveReviewTests(selected, input.config.review.review_tests),
    task_timeout_ms: Object.fromEntries(
      reviewerKeys.map((reviewer) => [
        reviewer,
        review.task_timeout_ms?.[reviewer] ?? input.config.engine.task_timeout_ms,
      ]),
    ) as ReviewerSamples,
    max_turns: Object.fromEntries(
      reviewerKeys.flatMap((reviewer) => {
        const maxTurns = review.max_turns?.[reviewer] ?? input.config.engine.max_turns;
        return maxTurns === undefined ? [] : [[reviewer, maxTurns]];
      }),
    ) as Partial<Record<Reviewer, number>>,
  };
}

export function reviewInputSize(input: Pick<ReviewInput, "changed_files" | "hunks">): {
  files: number;
  diffLines: number;
} {
  return {
    files: input.changed_files.length,
    diffLines: input.hunks.reduce((sum, hunk) => sum + changedLines(hunk.text), 0),
  };
}

/** §39/§55: measure only selected, scoped source changes before chunking. */
export function exceedsSourceSampleThreshold(
  input: Pick<ReviewInput, "changed_files" | "hunks">,
  classifications: Record<string, string>,
  profile: Pick<EffectiveProfile, "chunk_max_files" | "chunk_max_lines">,
  scopedPaths?: ReadonlySet<string>,
): boolean {
  const sourceFiles = new Set(
    input.changed_files.filter(
      (file) => classifications[file] === "source" && (!scopedPaths || scopedPaths.has(file)),
    ),
  );
  const size = reviewInputSize({
    changed_files: [...sourceFiles],
    hunks: input.hunks.filter((hunk) => sourceFiles.has(hunk.file)),
  });
  return size.files > profile.chunk_max_files || size.diffLines > profile.chunk_max_lines;
}
function changedLines(text: string): number {
  return text
    .split(/\r?\n/)
    .filter(
      (line) =>
        (line.startsWith("+") && !line.startsWith("+++")) ||
        (line.startsWith("-") && !line.startsWith("---")),
    ).length;
}

function matchingSecurityPath(
  patterns: string[],
  files: string[],
): { pattern: string; files: number } | undefined {
  for (const pattern of patterns) {
    const matches = matchingSecurityPaths([pattern], files);
    if (matches.size) return { pattern, files: matches.size };
  }
  return undefined;
}

export function matchingSecurityPaths(patterns: string[], files: string[]): Set<string> {
  const matches = new Set<string>();
  for (const pattern of patterns) {
    if (!safeSecurityPath(pattern)) continue;
    const normalizedPattern = normalizeSecurityPath(pattern);
    if (!normalizedPattern) continue;
    try {
      for (const file of files) {
        const normalizedFile = normalizeSecurityPath(file);
        if (
          normalizedFile &&
          picomatch.isMatch(normalizedFile, normalizedPattern, { dot: true, strictBrackets: true })
        )
          matches.add(file);
      }
    } catch {}
  }
  return matches;
}

function safeSecurityPath(value: string): boolean {
  return (
    !!value &&
    !value.startsWith("!") &&
    !value.startsWith("/") &&
    !value.startsWith("\\") &&
    !/^[A-Za-z]:[\\/]/.test(value) &&
    !value.split(/[\\/]+/).includes("..")
  );
}

function normalizeSecurityPath(value: string): string | undefined {
  const normalized = value.replaceAll("\\", "/").replace(/^\.\//, "");
  return safeSecurityPath(normalized) ? normalized : undefined;
}

function profile(config: Config, name: string): ProfileConfig {
  const found = config.profiles[name];
  if (found) return found;
  if (name === "standard") return STANDARD_PROFILE;
  if (name === "deep") return DEEP_PROFILE;
  if (name === "quick") return QUICK_PROFILE;
  if (name === "triage") return TRIAGE_PROFILE;
  if (name === "scan") return SCAN_PROFILE;
  throw new Error(`unknown profile: ${name}`);
}

function normalizeSamples(value: ProfileConfig["samples"], maintainability: boolean): ReviewerSamples {
  return {
    ...(typeof value === "number"
      ? { correctness: value, guidelines: value, security: value }
      : {
          correctness: value.correctness ?? 1,
          guidelines: value.guidelines ?? 1,
          security: value.security ?? 1,
        }),
    ...(maintainability
      ? { maintainability: typeof value === "number" ? value : (value.maintainability ?? 1) }
      : {}),
  };
}
