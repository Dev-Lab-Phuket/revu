import { ConfigSchema } from "../../../src/config.ts";
import { FIXER_MAX_TURNS } from "../../../src/fix/agent.ts";
import { fixBranchName, fixCommitMessage } from "../../../src/fix/identity.ts";
import type { FixTarget } from "../../../src/fix/plan.ts";
import { commandReplyMarker } from "../../../src/feedback/command-delivery.ts";

const repository = "owner/repo";
const pull = 42;
const comment = "123";
const head = "a".repeat(40);
const base = "b".repeat(40);
const { fix, repos } = ConfigSchema.parse({ repos: [{ path: "/fixture" }] });
const branchInput = { pr: pull, head_sha: head, comment_id: comment };
const vectors = {
  repository, pull, comment, head, base,
  branch: fixBranchName({ ...branchInput, prefix: repos[0]!.fix_branch_prefix }),
  custom_branch: fixBranchName({ ...branchInput, prefix: "verified/patch" }),
  commit_message: fixCommitMessage({ pr: pull, targets: [{} as FixTarget] }),
  // These reference-private literals are pinned by the production-path Rust tests.
  no_findings: "No open revu findings.",
  receipt_marker: commandReplyMarker(comment),
  timeout_ms: fix.timeout_ms,
  verify_timeout_ms: fix.verify_timeout_ms,
  max_files: fix.max_files,
  max_diff_bytes: fix.max_diff_bytes,
  max_cost_usd: fix.max_cost_usd,
  max_turns: FIXER_MAX_TURNS,
  verifier_cap: 1_000_000,
};
const file = Bun.file(new URL("./cases.json", import.meta.url));
const expected = JSON.stringify(vectors, null, 2) + "\n";
if (await file.text() !== expected) throw new Error("Fixer vectors differ from the pinned reference");
