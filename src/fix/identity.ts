import { createHash } from "node:crypto";
import type { FixTarget } from "./plan.ts";

export interface FixBranchNameInput {
  prefix: string;
  pr: number;
  head_sha: string;
  comment_id: string;
}

export function fixBranchName({ prefix, pr, head_sha, comment_id }: FixBranchNameInput): string {
  if (!safePositive(pr)) throw new Error("invalid PR number");
  if (!/^\d+$/.test(comment_id)) throw new Error("invalid comment id");
  if (!/^[a-f0-9]{40}$/.test(head_sha)) throw new Error("invalid head SHA");
  if (!safeGitBranch(prefix, 79)) throw new Error("invalid fix branch prefix");
  const branch = `${prefix}/pr-${pr}-${head_sha.slice(0, 12)}-${receipt(comment_id)}`;
  if (!safeGitBranch(branch, 120)) throw new Error("fix branch name is too long");
  return branch;
}

export function fixCommitMessage({ pr, targets }: { pr: number; targets: readonly FixTarget[] }): string {
  if (!safePositive(pr) || targets.length === 0) throw new Error("invalid fix commit input");
  return `revu: apply ${targets.length} reviewed ${targets.length === 1 ? "fix" : "fixes"} to PR #${pr}`;
}

function safePositive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export function safeGitBranch(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= max &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) &&
    !value.includes("..") &&
    !value.includes("//") &&
    !value.endsWith("/") &&
    !value.split("/").some((part) => part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))
  );
}

function receipt(comment_id: string): string {
  return createHash("sha256").update(comment_id).digest("hex").slice(0, 8);
}
