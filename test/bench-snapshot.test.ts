import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { goldenPath } from "../src/bench/record.ts";
import { captureBenchmarkSnapshot } from "../src/bench/snapshot.ts";
import { toOutputStats } from "../src/output/protocol.ts";
import { StateDb, findingFingerprint } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";

const finding: Finding = {
  id: "f",
  source: "correctness",
  kind: "bug",
  severity: "high",
  file: "src/a.ts",
  line: 1,
  title: "bug",
  body: "body",
  confidence: 1,
  verdict: "real",
};

test("freezes compatible golden bytes and scores the reviewed tree", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "src/a.ts"), "const value = 1;\n");
    const head = await commit(repo);
    const tree = await run(repo, ["rev-parse", `${head}^{tree}`]);
    const target = goldenPath(repo, "owner/repo", 1);
    await mkdir(join(repo, ".revu/bench/owner/repo"), { recursive: true });
    const golden = {
      version: 1,
      repo: "owner/repo",
      pr: 1,
      head_sha: head,
      base_sha: head,
      captured_at: "2026-01-01T00:00:00.000Z",
      complete: true,
      entries: [
        {
          thread_id: "t",
          comment_id: null,
          file: "src/a.ts",
          line: 1,
          side: "RIGHT",
          original_line: null,
          original_commit: null,
          source: null,
          fingerprint: null,
          title: "bug",
          body: "body",
          source_kind: "bot",
          resolved: false,
          outdated: false,
          minimized: false,
          verdict: "real",
        },
      ],
    };
    await writeFile(target, YAML.stringify(golden));
    const captured = await captureBenchmarkSnapshot({
      runId: "run",
      repo: "owner/repo",
      pr: 1,
      mode: "pr",
      scope: "full",
      headSha: head,
      baseSha: head,
      sourceRoot: repo,
      targetRoot: repo,
      findings: [finding],
      capturedAt: "2026-01-01T00:00:01.000Z",
    });
    expect(captured.snapshot.tree_sha).toBe(tree);
    expect(captured.snapshot.tree_sha).not.toBe(head);
    expect(captured.snapshot.completeness_reasons).toEqual([]);
    expect(captured.metrics).toMatchObject({ bench_recall: 1, bench_precision: 1, bench_status: "ok" });
    const frozen = captured.snapshot.golden_bytes;
    await writeFile(target, "malformed");
    expect(captured.snapshot.golden_bytes).toBe(frozen);
  });
});

test("uses PR worktree for prediction identity and owner checkout for golden", async () => {
  await withRepo(async (source) => {
    await withRepo(async (owner) => {
      await writeFile(join(source, "src/a.ts"), "PR_WORKTREE\n");
      const head = await commit(source);
      const targetBase = "c".repeat(40);
      const diffBase = "b".repeat(40);
      await writeFile(join(owner, "src/a.ts"), "OWNER_EDIT\n");
      const target = goldenPath(owner, "owner/repo", 1);
      await mkdir(join(owner, ".revu/bench/owner/repo"), { recursive: true });
      await writeFile(
        target,
        YAML.stringify({
          version: 1,
          repo: "owner/repo",
          pr: 1,
          head_sha: head,
          base_sha: targetBase,
          captured_at: "2026-01-01T00:00:00.000Z",
          complete: true,
          entries: [],
        }),
      );
      const captured = await captureBenchmarkSnapshot({
        runId: "separate-roots",
        repo: "owner/repo",
        pr: 1,
        mode: "pr",
        scope: "full",
        headSha: head,
        baseSha: diffBase,
        targetBaseSha: targetBase,
        sourceRoot: source,
        targetRoot: owner,
        findings: [finding],
      });
      expect(captured.snapshot).toMatchObject({ base_sha: diffBase, target_base_sha: targetBase });
      expect(captured.snapshot.predictions[0]?.fingerprint).toBe(
        findingFingerprint({ repo: "owner/repo", file: "src/a.ts", kind: "bug", lineText: "PR_WORKTREE" }),
      );
      expect(captured.metrics.bench_status).toBe("ok");
    });
  });
});

test("persists ambiguous automatic scoring as unscorable", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "src/a.ts"), "MATCHED_LINE\n");
    const head = await commit(repo);
    const fingerprint = findingFingerprint({
      repo: "owner/repo",
      file: "src/a.ts",
      kind: "bug",
      lineText: "MATCHED_LINE",
    });
    const target = goldenPath(repo, "owner/repo", 1);
    await mkdir(join(repo, ".revu/bench/owner/repo"), { recursive: true });
    const entry = (thread_id: string, verdict: "real" | "false") => ({
      thread_id,
      comment_id: null,
      file: "src/a.ts",
      line: 1,
      side: "RIGHT",
      original_line: null,
      original_commit: null,
      source: null,
      fingerprint,
      title: "bug",
      body: "body",
      source_kind: "bot",
      resolved: false,
      outdated: false,
      minimized: false,
      verdict,
    });
    await writeFile(
      target,
      YAML.stringify({
        version: 1,
        repo: "owner/repo",
        pr: 1,
        head_sha: head,
        base_sha: head,
        captured_at: "2026-01-01T00:00:00.000Z",
        complete: true,
        entries: [entry("real-thread", "real"), entry("false-thread", "false")],
      }),
    );
    const captured = await captureBenchmarkSnapshot({
      runId: "ambiguous",
      repo: "owner/repo",
      pr: 1,
      mode: "pr",
      scope: "full",
      headSha: head,
      baseSha: head,
      sourceRoot: repo,
      targetRoot: repo,
      findings: [finding],
    });
    expect(captured.metrics).toMatchObject({
      bench_recall: null,
      bench_precision: null,
      bench_coverage: null,
      bench_status: "unscorable",
    });
    expect(toOutputStats(captured.metrics)).toMatchObject({ bench_status: "unscorable" });
    expect(captured.snapshot).toMatchObject({ complete: true });
    expect(captured.snapshot.golden_bytes).not.toBeNull();
    expect(captured.snapshot.golden_digest).not.toBeNull();
    const state = await StateDb.open(":memory:");
    try {
      state.startRun({ id: "ambiguous", repo: "owner/repo", pr: 1, mode: "pr" });
      state.finishRun("ambiguous");
      state.recordBenchmarkSnapshot(captured);
      expect(state.getRun("ambiguous")).toMatchObject({ bench_status: "unscorable" });
      expect(state.getBenchmarkSnapshot("ambiguous")?.snapshot).toMatchObject({
        golden_bytes: captured.snapshot.golden_bytes,
        golden_digest: captured.snapshot.golden_digest,
      });
    } finally {
      state.close();
    }
  });
});

test("persists bounded incomplete oversized and unavailable-source evidence", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "src/a.ts"), "SOURCE\n");
    const head = await commit(repo);
    const state = await StateDb.open(":memory:");
    const persist = (runId: string, captured: Awaited<ReturnType<typeof captureBenchmarkSnapshot>>) => {
      state.startRun({ id: runId, repo: "owner/repo", pr: 1, mode: "pr" });
      state.finishRun(runId);
      state.recordBenchmarkSnapshot(captured);
      expect(state.getBenchmarkSnapshot(runId)?.snapshot).toEqual(captured.snapshot);
      expect(
        state.findBenchmarkSnapshot({
          repo: "owner/repo",
          pr: 1,
          head_sha: head,
          target_base_sha: head,
        }),
      ).toBeNull();
    };
    try {
      const oversized = await captureBenchmarkSnapshot({
        runId: "oversized",
        repo: "owner/repo",
        pr: 1,
        mode: "pr",
        scope: "full",
        headSha: head,
        baseSha: head,
        sourceRoot: repo,
        targetRoot: repo,
        findings: Array.from({ length: 10_001 }, (_, index) => ({
          ...finding,
          id: `oversized-${index}`,
          title: `finding ${index}`,
        })),
      });
      expect(oversized.snapshot).toMatchObject({ complete: false, predictions: [] });
      expect(oversized.snapshot.completeness_reasons).toContain("prediction limit exceeded");
      expect(Buffer.byteLength(JSON.stringify(oversized.snapshot))).toBeLessThanOrEqual(16 * 1024 * 1024);
      persist("oversized", oversized);

      const unavailable = await captureBenchmarkSnapshot({
        runId: "unavailable",
        repo: "owner/repo",
        pr: 1,
        mode: "pr",
        scope: "full",
        headSha: head,
        baseSha: head,
        sourceRoot: join(repo, "missing-worktree"),
        targetRoot: repo,
        findings: [finding],
      });
      expect(unavailable.snapshot.complete).toBeFalse();
      expect(unavailable.snapshot.completeness_reasons).toEqual(
        expect.arrayContaining(["reviewed tree unavailable", "prediction source unavailable: src/a.ts"]),
      );
      persist("unavailable", unavailable);
    } finally {
      state.close();
    }
  });
}, 30_000);

test("keeps missing and symlink golden evidence unscored", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "src/a.ts"), "const value = 1;\n");
    const head = await commit(repo);
    const missing = await captureBenchmarkSnapshot({
      runId: "missing",
      repo: "owner/repo",
      pr: 1,
      mode: "pr",
      scope: "full",
      headSha: head,
      baseSha: head,
      sourceRoot: repo,
      targetRoot: repo,
      findings: [finding],
    });
    expect(missing.metrics).toMatchObject({ bench_recall: null, bench_status: null });
    const target = goldenPath(repo, "owner/repo", 1);
    await mkdir(join(repo, ".revu/bench/owner/repo"), { recursive: true });
    await symlink(join(repo, "src/a.ts"), target);
    const unsafe = await captureBenchmarkSnapshot({
      runId: "unsafe",
      repo: "owner/repo",
      pr: 1,
      mode: "pr",
      scope: "full",
      headSha: head,
      baseSha: head,
      sourceRoot: repo,
      targetRoot: repo,
      findings: [finding],
    });
    expect(unsafe.snapshot.complete).toBeTrue();
    expect(unsafe.metrics.bench_status).toBeNull();
  });
});

test("bounds oversized prediction bodies before snapshot persistence", async () => {
  await withRepo(async (repo) => {
    await writeFile(join(repo, "src/a.ts"), "SOURCE\n");
    const head = await commit(repo);
    const body = `${"x".repeat(16_383)}😀`;
    const captured = await captureBenchmarkSnapshot({
      runId: "long-body",
      repo: "owner/repo",
      pr: 1,
      mode: "pr",
      scope: "full",
      headSha: head,
      baseSha: head,
      sourceRoot: repo,
      targetRoot: repo,
      findings: [{ ...finding, body }],
    });
    const prediction = captured.snapshot.predictions[0];
    expect(prediction).toMatchObject({
      fingerprint: findingFingerprint({
        repo: "owner/repo",
        file: "src/a.ts",
        kind: "bug",
        lineText: "SOURCE",
      }),
      file: finding.file,
      line: finding.line,
      side: "RIGHT",
      title: finding.title,
      body: "x".repeat(16_383),
    });
    expect(prediction?.body.length).toBeLessThanOrEqual(16_384);
    const state = await StateDb.open(":memory:");
    try {
      state.startRun({ id: "long-body", repo: "owner/repo", pr: 1, mode: "pr" });
      state.finishRun("long-body");
      state.recordBenchmarkSnapshot(captured);
      expect(state.getBenchmarkSnapshot("long-body")?.snapshot.predictions[0]).toEqual(prediction);
    } finally {
      state.close();
    }
  });
});

async function withRepo(body: (repo: string) => Promise<void>) {
  const repo = await mkdtemp(join(tmpdir(), "revu-bench-snapshot-"));
  try {
    await run(repo, ["init", "-b", "main"]);
    await run(repo, ["config", "user.email", "revu@example.com"]);
    await run(repo, ["config", "user.name", "revu"]);
    await mkdir(join(repo, "src"));
    await body(repo);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}
async function commit(repo: string) {
  await run(repo, ["add", "-A"]);
  await run(repo, ["commit", "-m", "test"]);
  return run(repo, ["rev-parse", "HEAD"]);
}
async function run(cwd: string, args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trim();
}
