import { type Prices, calculateCost } from "../cost.ts";
import { preparePrInput } from "../input/pr.ts";
import { type RunUsage, type Runner, partialRun } from "../runner/runner.ts";
import type { Finding } from "../types.ts";
import type { PrInfo, VcsProvider } from "../vcs/provider.ts";
import { type FixerRunMetadata, fixPrompt, runFixer } from "./agent.ts";
import { type FixDiffResult, inspectFixDiff, prepareWriteScope } from "./diff.ts";
import { fixBranchName, fixCommitMessage } from "./identity.ts";
import { buildFixPlan } from "./plan.ts";
import { PublicationAborted, publishPreparedFix } from "./publish.ts";
import { type FixVerifyResult, runFixVerify } from "./verify.ts";

const MAX_REPLY_BYTES = 4_096;

export interface FixCommandInput {
  repoPath: string;
  snapshot: PrInfo;
  findings: Finding[];
  comment_id: string;
  created_at: string;
  branch_prefix: string;
  verify_command: string;
  limits: { max_files: number; max_diff_bytes: number };
  timeout_ms: number;
  verify_timeout_ms: number;
  model?: string;
  prices: Prices;
  max_cost_usd: number;
  recordPublication: (publication: { branch: string; commit_sha: string }) => boolean | Promise<boolean>;
  runner: Runner;
  vcs: VcsProvider;
  signal?: AbortSignal;
}

export interface FixCommandResult {
  status: "completed" | "refused" | "failed";
  reply: string;
  branch?: string;
  commit_sha?: string;
  tree_sha?: string;
  ref_status?: "created" | "exists";
  usage?: RunUsage;
  cost_usd?: number;
  cost_complete: boolean;
  billing?: "api" | "subscription";
  run?: Omit<FixerRunMetadata, "usage">;
  verification?: FixVerifyResult;
  files?: FixDiffResult["files"];
  reason?: string;
  diff_bytes?: number;
}

export async function runFixCommand(input: FixCommandInput): Promise<FixCommandResult> {
  let prepared: Awaited<ReturnType<typeof preparePrInput>> | undefined;
  let plan: ReturnType<typeof buildFixPlan>;
  let branch: string;
  let message: string;
  try {
    plan = buildFixPlan({
      repo: input.snapshot.repo,
      base: input.snapshot.base_sha,
      head: input.snapshot.head_sha,
      findings: input.findings,
    });
    validateInput(input);
    branch = fixBranchName({
      prefix: input.branch_prefix,
      pr: input.snapshot.number,
      head_sha: input.snapshot.head_sha,
      comment_id: input.comment_id,
    });
    message = fixCommitMessage({ pr: input.snapshot.number, targets: plan.targets });
  } catch (error) {
    return refused(preflightReason(error));
  }

  let primary: FixCommandResult | undefined;
  let primaryThrew = false;
  let primaryError: unknown;
  try {
    primary = await (async () => {
      try {
        prepared = await preparePrInput(
          input.repoPath,
          { repo: input.snapshot.repo, number: input.snapshot.number },
          input.vcs,
          { full: true },
        );
      } catch {
        return refused("preparation failed");
      }
      if (
        prepared.pr !== input.snapshot.number ||
        prepared.head_sha.toLowerCase() !== input.snapshot.head_sha.toLowerCase()
      )
        return refused("preparation failed");

      let run: FixerRunMetadata;
      try {
        const writeScope = await prepareWriteScope(prepared.cwd, plan.allowlist);
        run = await runFixer({
          runner: input.runner,
          cwd: prepared.cwd,
          prompt: composeFixPrompt(plan.prompt, plan.allowlist),
          ...(input.model === undefined ? {} : { model: input.model }),
          timeoutMs: input.timeout_ms,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          writeScope,
        });
      } catch (error) {
        const partial = partialRun(error);
        return failed(
          "fixer execution failed",
          partial
            ? {
                usage: partial.usage,
                run: runMetadata(partial),
                ...costMetadata(input, partial.usage, partial.usageComplete, partial.billing),
              }
            : { cost_complete: false },
        );
      }
      const metadata = {
        ...costMetadata(input, run.usage, run.usageComplete, run.billing),
        usage: run.usage,
        run: runMetadata(run),
      };
      if (
        metadata.billing !== "subscription" &&
        metadata.cost_complete &&
        metadata.cost_usd !== undefined &&
        metadata.cost_usd > input.max_cost_usd
      )
        return failed("cost limit exceeded", metadata);
      if (run.timed_out || input.signal?.aborted) return failed("fixer execution failed", metadata);

      let diff: FixDiffResult;
      try {
        diff = await inspectFixDiff({
          cwd: prepared.cwd,
          allowlist: plan.allowlist,
          limits: input.limits,
        });
      } catch {
        return failed("diff inspection failed", metadata);
      }
      if (diff.status === "rejected")
        return failed("diff inspection failed", {
          ...metadata,
          files: diff.files,
          diff_bytes: diff.diff_bytes,
        });
      if (diff.status === "empty")
        return completed("no compliant changes produced", { ...metadata, files: [], diff_bytes: 0 });

      let verification: FixVerifyResult;
      try {
        verification = await runFixVerify({
          command: input.verify_command,
          cwd: prepared.cwd,
          timeoutMs: input.verify_timeout_ms,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
      } catch {
        return failed("verification failed", { ...metadata, files: diff.files, diff_bytes: diff.diff_bytes });
      }
      const extra = { ...metadata, verification, files: diff.files, diff_bytes: diff.diff_bytes };
      if (input.signal?.aborted) return failed("verification aborted", extra);
      if (verification.status === "timeout") return failed("verification timed out", extra);
      if (verification.status === "failed") return failed("verification failed", extra);
      let finalMetadata = extra;
      try {
        const finalDiff = await inspectFixDiff({
          cwd: prepared.cwd,
          allowlist: plan.allowlist,
          limits: input.limits,
        });
        finalMetadata = {
          ...metadata,
          verification,
          files: finalDiff.files,
          diff_bytes: finalDiff.diff_bytes,
        };
        if (finalDiff.status === "rejected")
          return failed("diff inspection failed", {
            ...finalMetadata,
            ...(finalDiff.reason === undefined ? {} : { reason: finalDiff.reason }),
          });
        if (finalDiff.status === "empty")
          return completed("no compliant changes produced", { ...finalMetadata, files: [], diff_bytes: 0 });
        diff = finalDiff;
      } catch {
        return failed("diff inspection failed", extra);
      }

      try {
        const published = await publishPreparedFix({
          provider: input.vcs,
          snapshot: input.snapshot,
          branch,
          message,
          receipt_created_at: input.created_at,
          parent_tree_sha: diff.parent_tree_sha,
          files: diff.files,
          diff_bytes: diff.diff_bytes,
          limits: input.limits,
          record: input.recordPublication,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
        return completed("fix published", { ...finalMetadata, ...published });
      } catch (error) {
        return failed(
          error instanceof PublicationAborted ? "publication aborted" : "publication failed",
          finalMetadata,
        );
      }
    })();
  } catch (error) {
    primaryThrew = true;
    primaryError = error;
  } finally {
    if (prepared) {
      try {
        await prepared.cleanup();
      } catch {
        if (primary)
          primary = {
            ...primary,
            status: primary.status === "completed" ? "failed" : primary.status,
            reply: bound([primary.reply, "cleanup failed"].filter(Boolean).join("; ")),
          };
      }
    }
  }
  if (primaryThrew) throw primaryError;
  if (primary) return primary;
  throw new Error("fix command ended without a result");
}

export function composeFixPrompt(planPrompt: string, allowlist: readonly string[]): string {
  return [
    fixPrompt,
    planPrompt,
    ["## Host allowlist", allowlist.map((path) => ["- ", path].join("")).join("\n")].join("\n"),
  ].join("\n\n");
}

function validateInput(input: FixCommandInput): void {
  const { snapshot } = input;
  if (snapshot.head_repo === undefined) throw new Error("evidence");
  if (snapshot.head_repo !== snapshot.repo || snapshot.is_cross_repository !== false) throw new Error("fork");
  if (
    !Number.isSafeInteger(input.timeout_ms) ||
    input.timeout_ms <= 0 ||
    !Number.isSafeInteger(input.verify_timeout_ms) ||
    input.verify_timeout_ms <= 0
  )
    throw new Error("limits");
}

function preflightReason(error: unknown): string {
  if (!(error instanceof Error)) return "invalid timeout, limit, or plan";
  if (error.message === "fork") return "fork PRs are not eligible for publication";
  if (error.message === "evidence") return "publication evidence unavailable";
  return "invalid timeout, limit, or plan";
}

function runMetadata(
  run: Pick<FixerRunMetadata, "steps" | "timed_out" | "usageComplete" | "finalized_after_cap">,
) {
  const { steps, timed_out, usageComplete, finalized_after_cap } = run;
  return {
    steps,
    ...(timed_out === undefined ? {} : { timed_out }),
    ...(usageComplete === undefined ? {} : { usageComplete }),
    ...(finalized_after_cap === undefined ? {} : { finalized_after_cap }),
  };
}

function costMetadata(
  input: Pick<FixCommandInput, "model" | "prices">,
  usage: RunUsage,
  usageComplete: boolean | undefined,
  billing?: "api" | "subscription",
): Pick<FixCommandResult, "cost_usd" | "cost_complete" | "billing"> {
  const cost = calculateCost(input.model, usage, input.prices);
  return {
    ...(cost.priced ? { cost_usd: cost.cost_usd } : {}),
    cost_complete: cost.priced && (usageComplete ?? true),
    ...(billing === undefined ? {} : { billing }),
  };
}

function completed(reply: string, extra: Omit<FixCommandResult, "status" | "reply">): FixCommandResult {
  return {
    status: "completed",
    reply: bound(reply),
    cost_complete: false,
    ...(extra as Partial<typeof extra>),
  };
}
function refused(
  reply: string,
  extra: Omit<FixCommandResult, "status" | "reply"> = { cost_complete: false },
): FixCommandResult {
  return {
    status: "refused",
    reply: bound(reply),
    cost_complete: false,
    ...(extra as Partial<typeof extra>),
  };
}
function failed(
  reply: string,
  extra: Omit<FixCommandResult, "status" | "reply"> = { cost_complete: false },
): FixCommandResult {
  return {
    status: "failed",
    reply: bound(reply),
    cost_complete: false,
    ...(extra as Partial<typeof extra>),
  };
}
function bound(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  return bytes.byteLength <= MAX_REPLY_BYTES
    ? value
    : new TextDecoder().decode(bytes.subarray(0, MAX_REPLY_BYTES));
}
