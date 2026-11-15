import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalReview } from "../src/cli/local.ts";
import { runPrReview } from "../src/cli/pr.ts";
import { ConfigSchema } from "../src/config.ts";
import type { ContextProvider } from "../src/context/provider.ts";
import { HindsightClient, type RecallHit } from "../src/memory/hindsight.ts";
import { LearningStore } from "../src/memory/learnings.ts";
import type { RunOptions, RunResult, Runner } from "../src/runner/runner.ts";
import type { StaticResult, StaticRunner } from "../src/stages/static.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding, RiskReport } from "../src/types.ts";
import type { PrInfo, PrRef, ReviewPostOptions, VcsProvider } from "../src/vcs/provider.ts";
import { withTestLearningLock } from "./helpers/learning-lock.ts";

const repoKey = "owner/name";
const plain: RecallHit = { id: "plain", text: "ordinary history", score: 1, tags: [], source: "review" };

test("local recall admits only current TUI projections from disk state", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(join(repo, "state.db"));
  const learningStore = new LearningStore(join(await realpath(repo), "learnings.yaml"));
  try {
    const current = await committed(state, learningStore, "local-run", "a".repeat(40));
    const hit = await retainedHit(current, "accepted");
    await local(repo, state, [hit, plain], true);

    const undo = await withTestLearningLock(learningStore, (locked) =>
      state.prepareTuiUndo(current.actionId, "session", 1, locked),
    );
    expect(undo.claimToken).toBeDefined();
    expect(
      (
        await withTestLearningLock(learningStore, (locked) =>
          state.commitTuiUndo(current.actionId, undo.claimToken, locked),
        )
      ).status,
    ).toBe("committed");
    await local(repo, state, [hit, plain], false);

    const obsolete = await committed(state, learningStore, "superseded-run", "b".repeat(40));
    const obsoleteHit = await retainedHit(obsolete, "accepted");
    state.retainOutcome(repoKey, finding(obsolete.target), "question");
    await local(repo, state, [obsoleteHit, plain], false);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("PR recall rejects wrong-run TUI projections and preserves ordinary history", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(join(repo, "state.db"));
  const learningStore = new LearningStore(join(await realpath(repo), "learnings.yaml"));
  try {
    const current = await committed(state, learningStore, "pr-run", "c".repeat(40));
    await pr(repo, state, [await retainedHit(current, "accepted"), plain], true);
    await pr(repo, state, [await retainedHit({ ...current, runId: "other-run" }, "accepted"), plain], false);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("Hindsight TUI retention sends deterministic v2 apply and undo payloads", async () => {
  const bodies: unknown[] = [];
  const client = new HindsightClient({
    reviewBankId: "review::owner__name",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    },
  });
  const context = {
    source: "tui" as const,
    actionId: "action-1",
    runId: "run-1",
    targetFingerprint: "d".repeat(40),
    author: "matt",
    phase: "apply" as const,
  };
  const outcome = finding(context.targetFingerprint);
  await client.retainOutcome(outcome, "accepted", undefined, context);
  await client.retainOutcome(outcome, "accepted", undefined, context);
  await client.retainOutcome(outcome, "open", undefined, { ...context, phase: "undo" });

  const apply = bodies[1] as { operation_id: string; items: Array<{ tags: string[] }> };
  const repeat = bodies[3] as { operation_id: string };
  const undo = bodies[5] as { items: Array<{ tags: string[] }> };
  expect(apply.operation_id).toBe("a8f6666c-7408-433d-a875-59e0f4416c28");
  expect(repeat.operation_id).toBe(apply.operation_id);
  expect(apply.items[0]?.tags).toEqual([
    "outcome",
    "outcome:accepted",
    "file:a.ts",
    "rule:bug",
    "source:tui",
    `target:${context.targetFingerprint}`,
    "action:action-1",
    "run:run-1",
    "phase:apply",
    "author:matt",
    "retention:2",
  ]);
  expect(undo.items[0]?.tags).toEqual([
    "outcome",
    "outcome:open",
    "file:a.ts",
    "rule:bug",
    "source:tui",
    `target:${context.targetFingerprint}`,
    "action:action-1",
    "run:run-1",
    "phase:undo",
    "author:matt",
    "retention:2",
  ]);
});

async function local(repo: string, state: StateDb, hits: RecallHit[], current: boolean) {
  const runner = new FakeRunner(["[]"]);
  await runLocalReview({
    mode: "branch",
    ref: "HEAD~1",
    repo,
    config: ConfigSchema.parse({}),
    runner,
    context: ctx(),
    staticRunner: noStatic,
    state,
    recallClient: { recall: async () => ({ status: "ok" as const, hits, notes: [] }) },
  });
  expect(runner.calls[0]?.prompt).toContain("ordinary history");
  expect(runner.calls[0]?.prompt.includes("TUI projection")).toBe(current);
}

async function pr(repo: string, state: StateDb, hits: RecallHit[], current: boolean) {
  const runner = new FakeRunner(["[]"]);
  await runPrReview({
    number: 1,
    repo,
    dryRun: true,
    config: ConfigSchema.parse({}),
    runner,
    provider: new FakeVcs(repo),
    context: ctx(),
    staticRunner: noStatic,
    state,
    recallClient: { recall: async () => ({ status: "ok" as const, hits, notes: [] }) },
  });
  expect(runner.calls[0]?.prompt).toContain("ordinary history");
  expect(runner.calls[0]?.prompt.includes("TUI projection")).toBe(current);
}

async function committed(state: StateDb, learningStore: LearningStore, runId: string, target: string) {
  const entry = finding(target);
  state.startRun({ id: runId, repo: repoKey, mode: "branch" });
  state.retainOutcome(repoKey, entry, "open");
  state.appendOutputEvent({
    type: "finding.added",
    ts: "2026-01-01T00:00:00.000Z",
    run_id: runId,
    finding: entry,
  });
  const prepared = await withTestLearningLock(learningStore, (locked) =>
    state.prepareTuiAction(
      {
        requestId: crypto.randomUUID(),
        sessionId: "session",
        runId,
        findingId: entry.id,
        author: "matt",
        outcome: "accepted",
        expectedRevision: state.getTuiFinding({ runId, findingId: entry.id })?.outcome_revision ?? 0,
        learningStorePath: learningStore.path,
      },
      locked,
    ),
  );
  if (!prepared.actionId) throw new Error("action missing");
  const actionId = prepared.actionId;
  const claim = await withTestLearningLock(learningStore, (locked) => state.claimTuiAction(actionId, locked));
  if (!claim) throw new Error("claim missing");
  expect(
    (await withTestLearningLock(learningStore, (locked) => state.commitTuiAction(actionId, claim, locked)))
      .status,
  ).toBe("committed");
  return { actionId: prepared.actionId, runId, target };
}

async function retainedHit(
  context: { actionId: string; runId: string; target: string },
  outcome: "accepted" | "open",
): Promise<RecallHit> {
  let payload: { items: Array<{ tags: string[] }> } | undefined;
  const client = new HindsightClient({
    reviewBankId: "review::owner__name",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { items?: Array<{ tags: string[] }> };
      if (body.items) payload = body as { items: Array<{ tags: string[] }> };
      return Response.json({ ok: true });
    },
  });
  await client.retainOutcome(finding(context.target), outcome, undefined, {
    source: "tui",
    actionId: context.actionId,
    runId: context.runId,
    targetFingerprint: context.target,
    author: "matt",
    phase: "apply",
  });
  if (!payload) throw new Error("retention payload missing");
  return {
    id: context.actionId,
    text: "TUI projection",
    score: 1,
    tags: payload.items[0]?.tags ?? [],
    source: "review",
  };
}

class FakeRunner implements Runner {
  readonly name = "fake";
  calls: RunOptions[] = [];
  constructor(private outputs: string[]) {}
  async run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts);
    if (opts.agent === "verifier") return { text: "[]", tokens_est: 1, steps: 1, usage: usage() };
    return {
      text: correctnessOutput(opts.prompt, this.outputs.shift() ?? "[]"),
      tokens_est: 1,
      steps: 1,
      usage: usage(),
    };
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

class FakeVcs implements VcsProvider {
  readonly name = "fake";
  constructor(private repo: string) {}
  async prInfo(ref: PrRef): Promise<PrInfo> {
    return {
      ...ref,
      repo: repoKey,
      base_sha: await gitOut(this.repo, ["rev-parse", "HEAD~1"]),
      head_sha: await gitOut(this.repo, ["rev-parse", "HEAD"]),
      base_ref: "main",
      head_ref: "pr",
      author: "bob",
    };
  }
  async prDiff() {
    return "";
  }
  async listOpenPrs() {
    return [];
  }
  async checkoutWorktree(_ref: PrRef, dest: string) {
    await git(this.repo, ["clone", this.repo, dest]);
  }
  async postReview(_ref: PrRef, _opts: ReviewPostOptions) {
    return { commentIds: {}, summaryId: "s" };
  }
  async currentUser() {
    return "me";
  }
  async listThreads() {
    return { status: "ok" as const, threads: [], notes: [] };
  }
  async reply() {}
  async resolveThread() {}
  async checkRunAnnotations() {
    return { status: "ok" as const, annotations: [] };
  }
  async downloadArtifact() {
    return "missing" as const;
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

const noStatic = (): StaticRunner => ({
  kind: "host",
  run: async () => ({ tool: "none", status: "skipped", findings: [] }) satisfies StaticResult,
});
function ctx(): ContextProvider {
  return {
    name: "ctx",
    toolHints: () => "ctx",
    riskReport: async (): Promise<RiskReport> => ({ status: "ok", summary: "ok", entries: [] }),
    excerpt: async () => "",
    check: async () => ({ ok: true, detail: "ok" }),
  };
}
function finding(fingerprint: string): Finding {
  return {
    id: fingerprint,
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "a.ts",
    line: 2,
    title: "bug",
    body: "body",
    confidence: 1,
    fingerprint,
    verdict: "real",
  };
}
function usage() {
  return { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
}

function correctnessOutput(prompt: string, text: string): string {
  return prompt.includes("## Role instructions: correctness")
    ? `<!-- lenses -->
contracts: checked, none
lifecycle: checked, none
error flow: checked, none
placeholders/drift: checked, none
persistence: checked, none
concurrency/ordering: checked, none
inputs and boundaries: checked, none
<!-- /lenses -->
${text}`
    : text;
}
async function repoWithChange(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-recall-integration-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await writeFile(join(dir, "a.ts"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  await writeFile(join(dir, "a.ts"), "one\ntwo\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "head"]);
  return dir;
}
async function git(cwd: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(stderr);
}
async function gitOut(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trim();
}
