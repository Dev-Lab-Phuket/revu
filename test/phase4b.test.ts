import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalReview } from "../src/cli/local.ts";
import { runPrReview } from "../src/cli/pr.ts";
import { ConfigSchema } from "../src/config.ts";
import type { ContextProvider } from "../src/context/provider.ts";
import { HindsightClient, type RecallResult } from "../src/memory/hindsight.ts";
import type { RunOptions, RunResult, Runner } from "../src/runner/runner.ts";
import type { StaticResult, StaticRunner } from "../src/stages/static.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding, RiskReport } from "../src/types.ts";
import type { PrInfo, PrRef, ReviewPostOptions, VcsProvider } from "../src/vcs/provider.ts";

test("Hindsight client uses encoded review bank and optional dev bank for recall only", async () => {
  const calls: { url: string; method: string }[] = [];
  const client = new HindsightClient({
    reviewBankId: HindsightClient.reviewBankId("owner/name"),
    devBankId: "opencode::official",
    fetch: async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? "GET" });
      return Response.json({ results: [{ id: "h", text: "seen", score: 1, tags: ["t"] }] });
    },
  });
  const out = await client.recall(["a"], 5);
  expect(out.hits.map((hit) => hit.source)).toEqual(["review"]);
  expect(calls.map((call) => decodeURIComponent(new URL(call.url).pathname))).toEqual([
    "/v1/default/banks/review::owner__name/memories/recall",
    "/v1/default/banks/opencode::official/memories/recall",
  ]);
  expect(calls.every((call) => call.method === "POST")).toBe(true);
  expect(calls.join("\n")).not.toContain("owner/name");
});

test("invalid bank template fails open and performs no recall request", async () => {
  const repo = await repoWithChange();
  const out: string[] = [];
  try {
    const runner = new FakeRunner([json([finding()])]);
    const result = await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      config: ConfigSchema.parse({ hindsight: { bank_template: "opencode::{repo}" } }),
      runner,
      context: ctx(),
      staticRunner: noStatic,
      stdout: (s) => out.push(s),
    });
    expect(result.findings).toBe(1);
    expect(runner.calls[0]?.prompt).toContain('"status": "ok"');
    expect(runner.calls[0]?.prompt).toContain("## Tools available");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("enabled recall runs beside static/risk and reaches both reviewer prompts plus summary", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const order: string[] = [];
  const provider = new FakeVcs(repo);
  try {
    const runner = new FakeRunner([json([finding()]), json([])]);
    await runPrReview({
      number: 1,
      repo,
      post: true,
      config: ConfigSchema.parse({ review: { reviewers: ["correctness", "guidelines"] } }),
      runner,
      provider,
      context: ctx(order),
      staticRunner: () => ({
        kind: "host",
        run: async () => {
          order.push("static");
          return noFindings();
        },
      }),
      recallClient: {
        recall: async () => {
          order.push("recall");
          return recall({ hits: [hit({ text: "prior context" })] });
        },
      },
      state,
    });
    expect(order).toContain("risk");
    expect(order).toContain("recall");
    expect(runner.calls[0]?.prompt).toContain("prior context");
    expect(provider.postCalls[0]?.summaryMarkdown).toContain("### Memory");
    expect(provider.postCalls[0]?.summaryMarkdown).toContain("Hits: 1");
    expect(provider.postCalls[0]?.summaryMarkdown).not.toContain("prior context");
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("disabled and throwing recall preserve findings/post behavior", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  try {
    const disabled = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      config: ConfigSchema.parse({ hindsight: { enabled: false } }),
      runner: new FakeRunner([json([finding()])]),
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: noStatic,
      state,
    });
    const thrown = await runPrReview({
      number: 2,
      repo,
      dryRun: true,
      config: ConfigSchema.parse({}),
      runner: new FakeRunner([json([finding()])]),
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: noStatic,
      recallClient: {
        recall: async () => {
          throw new Error("down");
        },
      },
      state,
    });
    expect(thrown.findings).toBe(disabled.findings);
    expect(thrown.inline).toBe(disabled.inline);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("recall statuses fail open with identical final findings and no suppression", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  try {
    const base = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      config: ConfigSchema.parse({ hindsight: { enabled: false } }),
      runner: new FakeRunner([json([finding()])]),
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: noStatic,
      state,
    });
    const variants = [
      recall(),
      recall({ status: "partial", hits: [hit({ text: "rejected prior" })], notes: ["partial note"] }),
      recall({ status: "unavailable", notes: ["down"] }),
    ] as const;
    for (const [index, variant] of variants.entries()) {
      const out = await runPrReview({
        number: index + 2,
        repo,
        dryRun: true,
        config: ConfigSchema.parse({}),
        runner: new FakeRunner([json([finding()])]),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: noStatic,
        recallClient: { recall: async () => variant },
        state,
      });
      expect(out).toMatchObject({ findings: base.findings, inline: base.inline, overflow: base.overflow });
    }
    const thrown = await runPrReview({
      number: 5,
      repo,
      dryRun: true,
      config: ConfigSchema.parse({}),
      runner: new FakeRunner([json([finding()])]),
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: noStatic,
      recallClient: {
        recall: async () => {
          throw new Error("boom");
        },
      },
      state,
    });
    expect(thrown.findings).toBe(base.findings);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("disabled recall passes no memory context and local recall reaches report flow", async () => {
  const repo = await repoWithChange();
  try {
    const disabledRunner = new FakeRunner([json([finding()])]);
    const disabled = await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      config: ConfigSchema.parse({ hindsight: { enabled: false } }),
      runner: disabledRunner,
      context: ctx(),
      staticRunner: noStatic,
    });
    expect(disabled.findings).toBe(1);
    expect(disabledRunner.calls[0]?.prompt).toContain('"status": "ok"');
    const enabledRunner = new FakeRunner([json([finding()])]);
    const enabled = await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      config: ConfigSchema.parse({}),
      runner: enabledRunner,
      context: ctx(),
      staticRunner: noStatic,
      recallClient: { recall: async () => recall({ hits: [hit({ text: "local memory" })] }) },
    });
    expect(enabled.findings).toBe(1);
    expect(enabledRunner.calls[0]?.prompt).toContain("local memory");
    expect(await Bun.file(enabled.reportPath).exists()).toBe(true);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("dev recall flag without authoritative id notes partial context", async () => {
  const repo = await repoWithChange();
  try {
    const runner = new FakeRunner([json([finding()])]);
    const out: string[] = [];
    await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      config: ConfigSchema.parse({ hindsight: { recall_dev_bank: true } }),
      runner,
      context: ctx(),
      staticRunner: noStatic,
      recallClient: {
        client: { recall: async () => recall() },
        notes: ["dev recall unavailable: no authoritative bank id"],
      },
      stdout: (s) => out.push(s),
    });
    expect(runner.calls[0]?.prompt).toContain("dev recall unavailable");
    expect(out.join("\n")).not.toContain("Memory unavailable");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("FakeRunner accepts compact and spaced documentation candidates", async () => {
  const candidates = [
    { candidate_id: "documentation-1", group_id: "a".repeat(64), id: "11111111-1111-1111-1111-111111111111" },
    { candidate_id: "documentation-2", group_id: "b".repeat(64), id: "22222222-2222-2222-2222-222222222222" },
  ];
  for (const fixture of [JSON.stringify(candidates), JSON.stringify(candidates, null, 2)]) {
    const runner = new FakeRunner([]);
    const inventory = await runner.run({
      agent: "verifier",
      prompt: `# Documentation inventory\n${fixture}`,
    } as RunOptions);
    expect(JSON.parse(inventory.text).map((item: { candidate_id: string }) => item.candidate_id)).toEqual(
      candidates.map((candidate) => candidate.candidate_id),
    );
    const verification = await runner.run({ agent: "verifier", prompt: fixture } as RunOptions);
    const documentation = JSON.parse(verification.text).map(
      (item: { documentation?: { candidate_id: string; group_id: string } }) => ({
        candidate_id: item.documentation?.candidate_id,
        group_id: item.documentation?.group_id,
      }),
    );
    expect(documentation).toEqual(
      candidates.map(({ candidate_id, group_id }) => ({ candidate_id, group_id })),
    );
  }
});

class FakeRunner implements Runner {
  readonly name = "fake";
  calls: RunOptions[] = [];
  constructor(private outputs: string[]) {}
  async run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts);
    if (opts.agent === "verifier" && opts.prompt.includes("# Documentation inventory")) {
      const candidateIds = [...opts.prompt.matchAll(/"candidate_id"\s*:\s*"(documentation-\d+)"/g)].map(
        (m) => m[1],
      );
      return {
        text: JSON.stringify(
          candidateIds.map((candidate_id) => ({
            candidate_id,
            classification: "repository_only",
            claims: [],
          })),
        ),
        tokens_est: 1,
        steps: 1,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      };
    }
    if (opts.agent === "verifier") {
      const ids = [
        ...new Set(opts.prompt.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? []),
      ];
      const documentation = [
        ...opts.prompt.matchAll(
          /"candidate_id"\s*:\s*"(documentation-\d+)"\s*,\s*"group_id"\s*:\s*"([0-9a-f]{64})"/g,
        ),
      ];
      return {
        text: JSON.stringify(
          ids.map((id, index) => ({
            id,
            verdict: "real",
            line: 2,
            reason: "ok",
            ...(documentation[index]
              ? {
                  documentation: {
                    candidate_id: documentation[index]?.[1],
                    group_id: documentation[index]?.[2],
                    claims: [],
                  },
                  reason_source: "repository",
                  evidence_claims: [],
                }
              : {}),
          })),
        ),
        tokens_est: 1,
        steps: 1,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      };
    }
    return {
      text: correctnessOutput(opts.prompt, this.outputs.shift() ?? "[]"),
      tokens_est: 1,
      steps: 1,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    };
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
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

class FakeVcs implements VcsProvider {
  readonly name = "fake";
  postCalls: ReviewPostOptions[] = [];
  constructor(private repo: string) {}
  async prInfo(ref: PrRef): Promise<PrInfo> {
    return {
      ...ref,
      repo: "owner/name",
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
  async postReview(_ref: PrRef, opts: ReviewPostOptions) {
    this.postCalls.push(opts);
    return {
      commentIds: Object.fromEntries(
        opts.comments.map((comment, index) => [comment.fingerprint, `c${index}`]),
      ),
      summaryId: "s",
    };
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

const noStatic = (): StaticRunner => ({ kind: "host", run: async () => noFindings() });
const noFindings = (): StaticResult => ({ tool: "none", status: "skipped", findings: [] });

function ctx(order: string[] = []): ContextProvider {
  return {
    name: "ctx",
    toolHints: () => "ctx",
    riskReport: async (): Promise<RiskReport> => {
      order.push("risk");
      return { status: "ok", summary: "ok", entries: [] };
    },
    excerpt: async () => "",
    check: async () => ({ ok: true, detail: "ok" }),
  };
}
function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: randomUUID(),
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "a.ts",
    line: 2,
    title: "bug",
    body: "body",
    confidence: 1,
    verdict: "n/a",
    ...overrides,
  };
}
function recall(overrides: Partial<RecallResult> = {}): RecallResult {
  return { status: "ok", hits: [], notes: [], ...overrides };
}
function hit(overrides: Partial<RecallResult["hits"][number]> = {}): RecallResult["hits"][number] {
  return { id: "h", text: "text", score: 1, tags: [], source: "review", ...overrides };
}
function json(items: Finding[]) {
  return JSON.stringify(items);
}
async function repoWithChange(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p4b-"));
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
