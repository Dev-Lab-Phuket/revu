import { expect, test } from "bun:test";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeScanFindingIds, runLocalReview, safeRepoKey } from "../src/cli/local.ts";
import { runScan } from "../src/cli/scan.ts";
import { ConfigSchema } from "../src/config.ts";
import type { ContextProvider } from "../src/context/provider.ts";
import { prepareScanInput } from "../src/input/scan.ts";
import { validateOutputEvent } from "../src/output/protocol.ts";
import type { RunOptions, RunResult, Runner } from "../src/runner/runner.ts";
import { StateDb } from "../src/state/db.ts";
import type { RiskReport } from "../src/types.ts";

test("scan runs mocked review and verification without state or cache across output formats", async () => {
  const repo = await fixtureRepo();
  const statePath = join(repo, "missing-state.db");
  const previous = process.env.REVU_STATE_PATH;
  process.env.REVU_STATE_PATH = statePath;
  try {
    for (const outputFormat of ["text", "json", "stream-json"] as const) {
      const runner = new ScanRunner();
      const stdout: string[] = [];
      const result = await runScan({
        repo,
        config: config(),
        runner,
        context: context(),
        outputFormat,
        quiet: true,
        stdout: (line) => stdout.push(line),
      });

      expect(runner.calls.map((call) => call.agent)).toContain("reviewer");
      expect(runner.calls.map((call) => call.agent)).toContain("verifier");
      expect(result.reportPath).toContain(join(repo, ".revu", "reports"));
      expect(await Bun.file(result.reportPath).text()).toContain("revu scan report");
      expect(result.findings).toBe(1);
      expect(await Bun.file(statePath).exists()).toBe(false);
      await expect(access(join(repo, ".revu", "cache"))).rejects.toThrow();
      for (const cwd of runner.calls.map((call) => call.cwd)) {
        await expect(access(cwd)).rejects.toThrow();
      }

      if (outputFormat === "json") {
        const output = JSON.parse(stdout.at(-1) ?? "{}");
        expect(output.run.mode).toBe("scan");
        expect(output.findings[0]?.id).toMatch(/^[a-f0-9]{64}$/);
        expect(output.stats.cache).toMatchObject({ reason: "scan mode", reused: 0 });
      } else if (outputFormat === "stream-json") {
        const events = stdout.map((line) => JSON.parse(line));
        for (const event of events) expect(() => validateOutputEvent(event)).not.toThrow();
        expect(events.at(-1)).toMatchObject({ type: "run.completed", exit_code: 0 });
        expect(events.at(-1)?.stats.cache).toMatchObject({ reason: "scan mode", reused: 0 });
      } else {
        expect(stdout.join("\n")).toContain("a.ts:2");
      }
    }
  } finally {
    if (previous === undefined) {
      Reflect.deleteProperty(process.env, "REVU_STATE_PATH");
    } else {
      process.env.REVU_STATE_PATH = previous;
    }
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("non-persisted scan skips a configured Direct gate and keeps files full", async () => {
  const repo = await fixtureRepo();
  const runner = new ScanRunner();
  try {
    const result = await runScan({
      repo,
      profile: "standard",
      config: config({
        gate: "on",
        engine: {
          direct: {
            endpoints: { local: { transport: "openai-compatible", base_url: "http://127.0.0.1:4444" } },
            models: { "openai/**": "local" },
          },
        },
      }),
      runner,
      context: context(),
      quiet: true,
    });
    expect(result.exitCode).toBe(0);
    expect(runner.calls.filter(({ agent }) => agent === "gate")).toHaveLength(0);
    expect(runner.calls.filter(({ agent }) => agent === "reviewer")).toHaveLength(1);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("scan reports committed source exclusions through text, reports, and structured output", async () => {
  const repo = await fixtureRepo();
  try {
    await writeFile(join(repo, "binary.bin"), new Uint8Array([0, 1]));
    await writeFile(join(repo, "large.txt"), "x".repeat(1024 * 1024 + 1));
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "excluded"]);

    const text: string[] = [];
    const textResult = await runScan({
      repo,
      config: config(),
      runner: new ScanRunner(),
      context: context(),
      quiet: true,
      stdout: (line) => text.push(line),
    });
    expect(text.join("\n")).toContain("scan:binary");
    expect(text.join("\n")).toContain("scan:oversize");
    expect(await Bun.file(textResult.reportPath).text()).toContain("scan:binary");
    expect(await Bun.file(textResult.reportPath).text()).toContain("scan:oversize");

    const json: string[] = [];
    await runScan({
      repo,
      config: config(),
      runner: new ScanRunner(),
      context: context(),
      outputFormat: "json",
      quiet: true,
      stdout: (line) => json.push(line),
    });
    expect(JSON.parse(json.at(-1) ?? "{}").stats.excluded).toEqual([
      { file: "binary.bin", source: "scan:binary" },
      { file: "large.txt", source: "scan:oversize" },
    ]);

    const stream: string[] = [];
    await runScan({
      repo,
      config: config(),
      runner: new ScanRunner(),
      context: context(),
      outputFormat: "stream-json",
      quiet: true,
      stdout: (line) => stream.push(line),
    });
    expect(JSON.parse(stream.at(-1) ?? "{}").stats.excluded).toEqual([
      { file: "binary.bin", source: "scan:binary" },
      { file: "large.txt", source: "scan:oversize" },
    ]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("registered scan CLI help is available without review work", async () => {
  const child = Bun.spawn(["bun", "run", "src/cli/index.ts", "scan", "--help"], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await child.exited).toBe(0);
  const help = await new Response(child.stdout).text();
  expect(help).toContain("scan committed HEAD locally");
  expect(help).toContain("--persist");
  expect(help).toContain("persistence is opt-in");
});

test("scan forwards configDir through both local review paths", async () => {
  const source = await Bun.file(new URL("../src/cli/scan.ts", import.meta.url)).text();
  expect(source.match(/configDir \? \{ configDir \}/g)).toHaveLength(2);
});

test("scan persistence stores canonical scan findings, keeps cache off, and preserves first observation", async () => {
  const repo = await fixtureRepo();
  const state = await StateDb.open(join(repo, "state.db"));
  try {
    await runScan({
      repo,
      persist: true,
      state,
      config: config({ repos: [{ path: repo, scan: false }] }),
      runner: new ScanRunner(),
      context: context(),
      quiet: true,
      now: () => "2026-09-21T00:00:00.000Z",
    });
    const run = state.listRuns().at(-1);
    const first = state.listScanFindings(run?.repo ?? "missing");
    expect(first).toHaveLength(1);
    expect(first[0]?.repo).toBe(run?.repo);
    expect(run).toMatchObject({ mode: "scan", status: "completed", cache: { status: "off" } });
    await expect(access(join(repo, ".revu", "cache"))).rejects.toThrow();

    await runScan({
      repo,
      persist: true,
      state,
      config: config({ repos: [{ path: repo, scan: false }] }),
      runner: new ScanRunner(),
      context: context(),
      quiet: true,
      now: () => "2026-09-22T00:00:00.000Z",
    });
    const repeated = state.listScanFindings(state.listRuns().at(-1)?.repo ?? "missing")[0] as unknown as {
      first_run_id: string;
      last_run_id: string;
    };
    expect(repeated.first_run_id).not.toBe(repeated.last_run_id);
    expect(state.diagnostics().foreignKeys).toBe(1);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("manual scan persistence runs despite runtime scan=false without a GitHub origin", async () => {
  const repo = await fixtureRepo();
  const state = await StateDb.open(join(repo, "state.db"));
  const errors: string[] = [];
  try {
    await writeFile(
      join(repo, ".revu.yaml"),
      "revu:\n  scan: false\n  scan_issues: true\n  scan_fallback_owner: fallback\n  scan_close_resolved: false\n",
    );
    await git(repo, ["add", ".revu.yaml"]);
    await git(repo, ["commit", "-m", "runtime scan settings"]);
    await runScan({
      repo,
      persist: true,
      state,
      config: config({ repos: [{ path: repo, scan: false, scan_issues: true }] }),
      runner: new ScanRunner(),
      context: context(),
      quiet: true,
      stderr: (line) => errors.push(line),
    });
    expect(state.listRuns().at(-1)).toMatchObject({ status: "completed" });
    expect(state.listScanFindings(state.listRuns().at(-1)?.repo ?? "missing")).toHaveLength(1);
    expect(errors.join("\n")).toContain("GitHub origin unavailable; issues skipped");
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("persistent scans share the scheduler lease and release it after completion or failure", async () => {
  const repo = await fixtureRepo();
  const state = await StateDb.open(join(repo, "state.db"));
  const now = "2026-09-21T00:00:00.000Z";
  const repoKey = await safeRepoKey(await realpath(repo));
  const head = (await gitOutput(repo, ["rev-parse", "HEAD"])).trim();
  try {
    await runScan({
      repo,
      persist: true,
      state,
      config: config(),
      runner: new ScanRunner(),
      context: context(),
      quiet: true,
      now: () => now,
    });
    expect(state.acquireScanLease(repoKey, "after-success", head, now, 24 * 60 * 60 * 1000)).toBe(true);
    state.releaseScanLease(repoKey, "after-success");

    await expect(
      runScan({
        repo,
        persist: true,
        profile: "missing",
        state,
        config: config(),
        runner: new ScanRunner(),
        context: context(),
        quiet: true,
        now: () => now,
      }),
    ).rejects.toThrow("unknown profile");
    expect(state.acquireScanLease(repoKey, "after-failure", head, now, 24 * 60 * 60 * 1000)).toBe(true);
    state.releaseScanLease(repoKey, "after-failure");

    const mismatched = new ScanRunner();
    expect(state.acquireScanLease(repoKey, "holder", head, now, 24 * 60 * 60 * 1000)).toBe(true);
    await expect(
      runScan({
        repo,
        persist: true,
        state,
        config: config(),
        runner: mismatched,
        context: context(),
        quiet: true,
        lease: { repo: repoKey, owner: "holder", head: "0".repeat(40) },
      }),
    ).rejects.toThrow("scan lease handoff mismatch");
    expect(mismatched.calls).toEqual([]);
    expect(state.acquireScanLease(repoKey, "other", head, now, 24 * 60 * 60 * 1000)).toBe(false);
    state.releaseScanLease(repoKey, "holder");
    expect(state.acquireScanLease(repoKey, "other", head, now, 24 * 60 * 60 * 1000)).toBe(true);
    state.releaseScanLease(repoKey, "other");

    expect(state.acquireScanLease(repoKey, "holder", head, now, 24 * 60 * 60 * 1000)).toBe(true);
    const blocked = new ScanRunner();
    const runs = state.listRuns().length;
    const result = await runScan({
      repo,
      persist: true,
      state,
      config: config(),
      runner: blocked,
      context: context(),
      quiet: true,
      now: () => now,
    });
    expect(result).toMatchObject({ exitCode: 2, findings: 0, text: "scan already in progress" });
    expect(blocked.calls).toEqual([]);
    expect(state.listRuns()).toHaveLength(runs);
    state.releaseScanLease(repoKey, "holder");
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("scan lease takeover rejects stale persistence without changing scan rows", async () => {
  const repo = await fixtureRepo();
  const state = await StateDb.open(join(repo, "state.db"));
  const now = "2026-09-21T00:00:00.000Z";
  const repoKey = await safeRepoKey(await realpath(repo));
  const head = (await gitOutput(repo, ["rev-parse", "HEAD"])).trim();
  try {
    expect(state.acquireScanLease(repoKey, "old", head, now, 24 * 60 * 60 * 1000)).toBe(true);
    const runner = new ScanRunner();
    const run = runner.run.bind(runner);
    runner.run = async (options) => {
      const result = await run(options);
      if (options.agent === "verifier") {
        state.releaseScanLease(repoKey, "old");
        state.acquireScanLease(repoKey, "replacement", head, now, 24 * 60 * 60 * 1000);
      }
      return result;
    };
    await expect(
      runScan({
        repo,
        persist: true,
        state,
        config: config(),
        runner,
        context: context(),
        quiet: true,
        now: () => now,
        lease: { repo: repoKey, owner: "old", head },
      }),
    ).rejects.toThrow("scan lease lost; scan state not persisted");
    expect(state.listScanFindings(repoKey)).toEqual([]);
    expect(state.hasScanLease(repoKey, "replacement")).toBe(true);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("non-persistent scans ignore the scan lease", async () => {
  const repo = await fixtureRepo();
  const state = await StateDb.open(join(repo, "state.db"));
  const now = "2026-09-21T00:00:00.000Z";
  const repoKey = await safeRepoKey(await realpath(repo));
  const head = (await gitOutput(repo, ["rev-parse", "HEAD"])).trim();
  try {
    expect(state.acquireScanLease(repoKey, "holder", head, now, 24 * 60 * 60 * 1000)).toBe(true);
    const runner = new ScanRunner();
    await runScan({ repo, state, config: config(), runner, context: context(), quiet: true });
    expect(runner.calls).not.toEqual([]);
    expect(state.acquireScanLease(repoKey, "next", head, now, 24 * 60 * 60 * 1000)).toBe(false);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("scan applies configured ignore and committed path filters before reviewer invocation", async () => {
  const repo = await fixtureRepo();
  try {
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, "src/ignored.ts"), "ignored\n");
    await writeFile(join(repo, "outside.ts"), "outside\n");
    await writeFile(join(repo, ".coderabbit.yaml"), "reviews:\n  path_filters: ['src/**']\n");
    await writeFile(join(repo, "src/keep.ts"), "kept\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "selection"]);
    const runner = new ScanRunner();
    const stdout: string[] = [];
    await runScan({
      repo,
      config: config({ ignore: ["src/ignored.ts"] }),
      runner,
      context: context(),
      quiet: true,
      stdout: (line) => stdout.push(line),
    });

    const prompts = runner.calls.map((call) => call.prompt).join("\n");
    expect(prompts).toContain("src/keep.ts");
    expect(prompts).not.toContain("src/ignored.ts");
    expect(prompts).not.toContain("outside.ts");
    expect(stdout.join("\n")).toContain("review.ignore");
    expect(stdout.join("\n")).toContain("reviews.path_filters");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("scan routes pure test and docs chunks through configured cheap and skip policies", async () => {
  const repo = await fixtureRepo();
  try {
    await mkdir(join(repo, "test"), { recursive: true });
    await mkdir(join(repo, "docs"), { recursive: true });
    await writeFile(join(repo, "test/a.test.ts"), "test\n");
    await writeFile(join(repo, "docs/a.md"), "docs\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "routing"]);
    const cheap = new ScanRunner();
    await runScan({
      repo,
      config: config({ review_tests: "cheap", ignore: ["a.ts"] }),
      runner: cheap,
      context: context(),
      quiet: true,
    });
    expect(cheap.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
    expect(
      cheap.calls
        .filter((call) => call.agent === "reviewer" && call.prompt.includes("test/a.test.ts"))
        .every((call) => call.model === "openai/gpt-5.6-luna"),
    ).toBe(true);

    const skip = new ScanRunner();
    await runScan({
      repo,
      config: config({ review_tests: "skip", ignore: ["a.ts"] }),
      runner: skip,
      context: context(),
      quiet: true,
    });
    expect(skip.calls).toEqual([]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("scan rejects unknown profiles without leaking its detached worktree", async () => {
  const repo = await fixtureRepo();
  try {
    const before = await gitOutput(repo, ["worktree", "list", "--porcelain"]);
    await expect(
      runScan({ repo, profile: "missing", config: config(), runner: new ScanRunner(), context: context() }),
    ).rejects.toThrow("unknown profile");
    expect(await gitOutput(repo, ["worktree", "list", "--porcelain"])).toBe(before);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("scan finding IDs and contributor keys are stable across completion order", () => {
  const normalize = (order: string[]) => {
    const findings = order.map((id) => ({
      id,
      source: "correctness" as const,
      kind: "bug" as const,
      severity: "high" as const,
      file: "a.ts",
      line: 2,
      title: "Same",
      body: "Same",
      confidence: 1,
      verdict: "n/a" as const,
    }));
    const contributors = Object.fromEntries(
      order.map((id) => [
        id,
        [
          {
            raw_id: id,
            identity: {
              chunk_id: id === "first" ? "chunk-a" : "chunk-b",
              reviewer: "correctness",
              sample_index: id === "first" ? 1 : 2,
            },
          },
        ],
      ]),
    );
    return normalizeScanFindingIds(
      { head_sha: "head" } as never,
      {
        findings,
        attributions: new Map(order.map((id) => [id, { chunk_id: id }])),
        attribution: { contributors },
      } as never,
    ) as {
      findings: typeof findings;
      attribution: { contributors: Record<string, (typeof contributors)[string]> };
    };
  };
  const forward = normalize(["first", "second"]);
  const reversed = normalize(["second", "first"]);
  const ids = (result: typeof forward): Record<string, string> =>
    Object.fromEntries(
      result.findings.map((finding) => [
        result.attribution.contributors[finding.id]?.[0]?.identity.chunk_id,
        finding.id,
      ]),
    ) as Record<string, string>;

  expect(ids(forward)).toEqual(ids(reversed));
  expect(Object.values(ids(forward))).toHaveLength(2);
  expect(new Set(Object.values(ids(forward))).size).toBe(2);
  expect(Object.values(ids(forward)).every((id) => /^[a-f0-9]{64}$/.test(id))).toBe(true);
  expect(Object.keys(forward.attribution.contributors).sort()).toEqual(Object.values(ids(forward)).sort());
  expect(Object.keys(forward.attribution.contributors)).not.toContain("first");
  expect(Object.keys(forward.attribution.contributors)).not.toContain("second");
  expect(
    Object.values(forward.attribution.contributors)
      .map((items) => items[0]?.identity.chunk_id)
      .sort(),
  ).toEqual(["chunk-a", "chunk-b"]);
});

test("scan persistence callback runs before completion with final scope", async () => {
  const repo = await fixtureRepo();
  const state = await StateDb.open(join(repo, "state.db"));
  const runId = "scan-persist-success";
  const errors: string[] = [];
  try {
    await writeFile(join(repo, "binary.bin"), new Uint8Array([0, 1]));
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "scan exclusion"]);
    const input = await prepareScanInput(repo);
    const expected = {
      head: input.head_sha,
      files: [...input.changed_files],
      exclusions: [...input.exclusions],
      repo: await realpath(repo),
    };
    await runLocalReview({
      mode: "scan",
      repo,
      config: config(),
      runner: new ScanRunner(),
      context: context(),
      preparedInput: input,
      state,
      noCache: true,
      runId,
      now: () => "2026-09-21T00:00:00.000Z",
      outputFormat: "text",
      stderr: (line) => errors.push(line),
      onScanPersist: async (persist) => {
        expect(persist.state.getRun(persist.runId)?.status).toBe("running");
        expect(persist).toMatchObject({
          runId,
          repo: expected.repo,
          head: expected.head,
          files: expected.files,
          exclusions: expected.exclusions,
          complete: true,
        });
        expect(persist.now()).toBe("2026-09-21T00:00:00.000Z");
        expect(await Bun.file(persist.reportPath).exists()).toBe(true);
        expect(persist.findings).toHaveLength(1);
        expect(persist.findings[0]).toMatchObject({ file: "a.ts", line: 2 });
        return { issues: { failed: 1, diagnostics: ["issue sync deferred"] } };
      },
    });
    expect(state.getRun(runId)).toMatchObject({ mode: "scan", status: "completed" });
    expect(state.getBenchmarkSnapshot(runId)).toBeNull();
    expect(errors.join("\n")).toContain("Scan issues: 1 failed; issue sync deferred");
    expect(state.getRun(runId)?.cache?.status).toBe("off");
    expect(state.listOutputEvents(runId).filter(({ event }) => event.type === "run.completed")).toHaveLength(
      1,
    );
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

test("scan persistence callback failure preserves report and uses failed lifecycle", async () => {
  const repo = await fixtureRepo();
  const state = await StateDb.open(join(repo, "state.db"));
  const runId = "scan-persist-failure";
  const errors: string[] = [];
  try {
    await expect(
      runLocalReview({
        mode: "scan",
        repo,
        config: config(),
        runner: new ScanRunner(),
        context: context(),
        preparedInput: await prepareScanInput(repo),
        state,
        noCache: true,
        runId,
        outputFormat: "stream-json",
        stderr: (line) => errors.push(line),
        onScanPersist: async ({ reportPath }) => {
          expect(await Bun.file(reportPath).exists()).toBe(true);
          throw new Error("persist failure");
        },
      }),
    ).rejects.toThrow("persist failure");
    expect(state.getRun(runId)?.status).toBe("failed");
    expect(errors.join("\n")).toContain("Local report: ");
    const eventTypes = state.listOutputEvents(runId).map(({ event }) => event.type);
    expect(eventTypes.filter((type) => type === "run.failed")).toHaveLength(1);
    expect(eventTypes.filter((type) => type === "run.completed")).toHaveLength(0);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 30_000);

class ScanRunner implements Runner {
  readonly name = "scan-test";
  calls: RunOptions[] = [];

  async run(options: RunOptions): Promise<RunResult> {
    this.calls.push(options);
    const text = options.agent === "reviewer" ? reviewFinding() : verifierFinding(options.prompt);
    return {
      text,
      tokens_est: 0,
      steps: 1,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    };
  }

  async check() {
    return { ok: true, detail: "ok" };
  }
}

function reviewFinding(): string {
  return `<!-- lenses -->
contracts: checked, none
lifecycle: checked, none
error flow: checked, none
placeholders/drift: checked, none
persistence: checked, none
concurrency/ordering: checked, none
inputs and boundaries: checked, none
<!-- /lenses -->
[{"source":"correctness","kind":"bug","severity":"high","file":"a.ts","line":2,"title":"Bug","body":"Body","confidence":1,"verdict":"n/a"}]`;
}

function verifierFinding(prompt: string): string {
  const id = /\"id\":\s*\"([^\"]+)\"/.exec(prompt)?.[1] ?? "missing";
  return JSON.stringify([{ id, verdict: "real", line: 2, reason: "confirmed" }]);
}

function config(input: Record<string, unknown> = {}) {
  const { repos, engine, ...review } = input;
  return ConfigSchema.parse({
    hindsight: { enabled: false },
    ...(repos === undefined ? {} : { repos }),
    ...(engine === undefined ? {} : { engine }),
    review: { reviewers: ["correctness"], samples: { correctness: 1 }, ...review },
    review_explicit_overrides: ["reviewers", "samples"],
  });
}

function context(): ContextProvider {
  return {
    name: "scan-test",
    toolHints: () => "none",
    riskReport: async (): Promise<RiskReport> => ({ status: "ok", summary: "", entries: [] }),
    excerpt: async () => "",
    check: async () => ({ ok: true, detail: "ok" }),
  };
}

async function fixtureRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "revu-scan-cli-"));
  await git(repo, ["init"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await writeFile(join(repo, "a.ts"), "first\nsecond\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "fixture"]);
  return repo;
}

async function git(cwd: string, args: string[]): Promise<void> {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
}

async function gitOutput(cwd: string, args: string[]): Promise<string> {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error(await new Response(child.stderr).text());
  return stdout;
}
