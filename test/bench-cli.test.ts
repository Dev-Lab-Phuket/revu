import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { goldenPath } from "../src/bench/record.ts";
import { runBenchRecordCommand, runBenchScoreCommand } from "../src/cli/bench.ts";
import type { Config } from "../src/config.ts";
import { StateDb } from "../src/state/db.ts";
import type { VcsProvider } from "../src/vcs/provider.ts";

const sha = "a".repeat(40);
const base = "b".repeat(40);
const config = {} as Config;

test("bench record creates one golden and score recomputes current verdicts", async () => {
  const root = await repo();
  const state = await StateDb.open(":memory:");
  try {
    const provider = {
      listAllThreads: async () => ({
        complete: true,
        reasons: [],
        repo: "owner/repo",
        pr: 1,
        head_sha: sha,
        base_sha: base,
        threads: [
          {
            id: "thread",
            root: { id: "comment", body: "title", author: "owner", author_type: "User" },
            file: "src/a.ts",
            line: 1,
            side: "RIGHT",
            original_line: null,
            original_commit: null,
            resolved: false,
            outdated: false,
            minimized: false,
            fingerprint: null,
          },
        ],
      }),
    } as unknown as VcsProvider;
    state.startRun({ id: "prior", repo: "owner/repo", pr: 1, mode: "pr" });
    state.finishRun("prior");
    state.recordBenchmarkSnapshot({
      snapshot: {
        version: 1,
        run_id: "prior",
        repo: "owner/repo",
        pr: 1,
        head_sha: sha,
        tree_sha: sha,
        base_sha: base,
        target_base_sha: base,
        mode: "pr",
        scope: "full",
        captured_at: "2026-01-01T00:00:00.000Z",
        complete: true,
        completeness_reasons: [],
        predictions: [
          { fingerprint: null, file: "src/a.ts", line: 1, side: "RIGHT", title: "title", body: "body" },
        ],
        golden_bytes: null,
        golden_digest: null,
      },
    });
    const recorded = await runBenchRecordCommand({ pr: 1, repo: root, config, provider, state });
    expect(recorded.exitCode).toBe(0);
    expect(await runBenchRecordCommand({ pr: 1, repo: root, config, provider, state })).toMatchObject({
      exitCode: 1,
    });
    const goldenFile = goldenPath(root, "owner/repo", 1);
    const golden = YAML.parse(await readFile(goldenFile, "utf8"));
    golden.entries[0].verdict = "real";
    await writeFile(goldenFile, YAML.stringify(golden));
    state.startRun({ id: "run", repo: "owner/repo", pr: 1, mode: "pr" });
    state.finishRun("run");
    state.recordBenchmarkSnapshot({
      snapshot: {
        version: 1,
        run_id: "run",
        repo: "owner/repo",
        pr: 1,
        head_sha: sha,
        tree_sha: sha,
        base_sha: base,
        target_base_sha: base,
        mode: "pr",
        scope: "full",
        captured_at: "2026-01-01T00:00:00.000Z",
        complete: true,
        completeness_reasons: [],
        predictions: [
          { fingerprint: null, file: "src/a.ts", line: 1, side: "RIGHT", title: "title", body: "body" },
        ],
        golden_bytes: null,
        golden_digest: null,
      },
    });
    const text: string[] = [];
    const scored = await runBenchScoreCommand({
      pr: 1,
      repo: root,
      config,
      state,
      stdout: (line) => text.push(line),
    });
    expect(scored).toMatchObject({
      exitCode: 0,
      result: { metrics: { recall: 1, precision: 1, coverage: 1 }, run_id: "run" },
    });
    expect(
      (await runBenchScoreCommand({ pr: 1, repo: root, run: "prior", config, state })).result,
    ).toMatchObject({ run_id: "prior", status: "ok" });
    expect(text.join("\n")).toContain("Recall 1.000");
    const json: string[] = [];
    const exact = await runBenchScoreCommand({
      pr: 1,
      repo: root,
      run: "run",
      json: true,
      config,
      state,
      stdout: (line) => json.push(line),
    });
    expect(exact.exitCode).toBe(0);
    expect(JSON.parse(json[0] ?? "{}").head_sha).toBe(sha);
    const priorSnapshot = state.getBenchmarkSnapshot("run");
    if (!priorSnapshot) throw new Error("missing prior snapshot");
    state.startRun({ id: "partial", repo: "owner/repo", pr: 1, mode: "pr" });
    state.finishRun("partial", { status: "partial" });
    state.recordBenchmarkSnapshot({
      snapshot: { ...priorSnapshot.snapshot, run_id: "partial", captured_at: "2026-01-02T00:00:00.000Z" },
    });
    const partialText: string[] = [];
    const partial = await runBenchScoreCommand({
      pr: 1,
      repo: root,
      run: "partial",
      config,
      state,
      stdout: (line) => partialText.push(line),
    });
    const partialJson: string[] = [];
    await runBenchScoreCommand({
      pr: 1,
      repo: root,
      run: "partial",
      json: true,
      config,
      state,
      stdout: (line) => partialJson.push(line),
    });
    expect(partial).toMatchObject({
      exitCode: 1,
      result: {
        status: "unscorable",
        reason: "partial run",
        metrics: { recall: null, precision: null, coverage: null },
      },
    });
    expect(partialText).toEqual(["Benchmark score unavailable: partial run"]);
    expect(JSON.parse(partialJson[0] ?? "{}")).toMatchObject({
      status: "unscorable",
      reason: "partial run",
      metrics: { recall: null, precision: null, coverage: null },
    });
    const fallback = await runBenchScoreCommand({ pr: 1, repo: root, config, state });
    expect(fallback.result.run_id).toBe("run");
    expect(state.getBenchmarkSnapshot("run")).toEqual(priorSnapshot);
    expect(
      (await runBenchScoreCommand({ pr: 1, repo: root, run: "missing", json: true, config, state })).exitCode,
    ).toBe(1);
    golden.entries.push(
      {
        thread_id: "unmatched-thread",
        comment_id: null,
        file: "src/missing.ts",
        line: 9,
        side: "RIGHT",
        original_line: null,
        original_commit: null,
        source: null,
        fingerprint: null,
        title: "missing title",
        body: "missing body",
        source_kind: "bot",
        resolved: false,
        outdated: false,
        minimized: false,
        verdict: "real",
      },
      {
        thread_id: "excluded-thread",
        comment_id: null,
        file: "src/a.ts",
        line: 1,
        side: "LEFT",
        original_line: null,
        original_commit: null,
        source: null,
        fingerprint: null,
        title: "excluded title",
        body: "excluded body",
        source_kind: "bot",
        resolved: false,
        outdated: false,
        minimized: false,
        verdict: "real",
      },
    );
    await writeFile(goldenFile, YAML.stringify(golden));
    const diagnostics: string[] = [];
    await runBenchScoreCommand({
      pr: 1,
      repo: root,
      config,
      state,
      stdout: (line) => diagnostics.push(line),
    });
    expect(diagnostics.join("\n")).toContain(
      "unmatched unmatched-thread src/missing.ts:9 missing title real",
    );
    expect(diagnostics.join("\n")).toContain("excluded excluded-thread: not current RIGHT side");
  } finally {
    state.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function repo() {
  const root = await mkdtemp(join(tmpdir(), "revu-bench-cli-"));
  await run(root, ["init", "-b", "main"]);
  await run(root, ["config", "user.email", "revu@example.com"]);
  await run(root, ["config", "user.name", "revu"]);
  await run(root, ["remote", "add", "origin", "git@github.com:owner/repo.git"]);
  return root;
}

async function run(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(stderr);
}
