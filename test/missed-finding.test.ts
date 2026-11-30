import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveLearningContext } from "../src/cli/learning-context.ts";
import { safeRepoKey } from "../src/cli/local.ts";
import {
  missDigest,
  parseMissProposal,
  proposeMiss,
  readMissProposal,
  serializeMissRecord,
  serializeMissReservation,
} from "../src/cli/missed-finding.ts";
import { applyMiss, listMisses } from "../src/cli/missed-finding-records.ts";
import { ConfigSchema } from "../src/config.ts";
import { type ChunkRerunManifest, manifestDigest, rerunManifestV3Digest } from "../src/input/chunk.ts";
import { renderLearnings } from "../src/input/pack.ts";
import { encodeRepoKey, learningRecordHash } from "../src/memory/learnings.ts";
import { JsonEventSink, toOutputStats } from "../src/output/protocol.ts";
import { filterFindings } from "../src/stages/filter.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";

function withManifestDigest(manifest: ChunkRerunManifest): ChunkRerunManifest {
  return { ...manifest, source: { ...manifest.source, digest: manifestDigest(manifest) } };
}
async function fixture(pr = false) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "revu-miss-")));
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", ...args], { cwd: dir });
    if (p.exitCode) throw new Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
  git("init");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgSign", "false");
  await writeFile(join(dir, "a.ts"), "export const a = 1;\nexport const b = 2;\n");
  await mkdir(join(dir, "src/x"), { recursive: true });
  await writeFile(join(dir, "src/x/a.ts"), "export const nested = 1;\n");
  git("add", "src/x/a.ts");
  git("add", "a.ts");
  git("commit", "-m", "fixture");
  if (pr) git("remote", "add", "origin", "https://github.com/example/repo.git");
  const commit = git("rev-parse", "HEAD");
  const key = await safeRepoKey(dir);
  const config = ConfigSchema.parse({
    repos: [{ path: dir, learnings: "repo" }],
    memory: { provider: "hindsight" },
    hindsight: { enabled: true },
  });
  const statePath = join(dir, "state.db");
  const db = await StateDb.open(statePath);
  const complete = (id = "run", findings: Finding[] = [], status: "completed" | "partial" = "completed") => {
    const raw = new Database(statePath);
    raw
      .query(
        "DELETE FROM run_events WHERE run_id = ? AND json_extract(event_json, '$.type') IN ('run.completed', 'run.failed')",
      )
      .run(id);
    raw.close();
    db.finishRun(id, { status, findings_n: findings.length });
    for (const finding of findings)
      db.appendOutputEvent({ type: "finding.added", ts: new Date().toISOString(), run_id: id, finding });
    db.appendOutputEvent({
      type: "run.completed",
      ts: new Date().toISOString(),
      run_id: id,
      stats: toOutputStats({ findings_n: findings.length }),
      exit_code: 0,
      ...(status === "partial" ? { status } : {}),
    });
  };
  const seed = (
    id = "run",
    mode: "branch" | "pr" | "scan" = pr ? "pr" : "branch",
    head = commit,
    recorded = false,
  ) => {
    db.startRun({ id, repo: key, mode, ...(mode === "pr" ? { pr: 5 } : {}) });
    db.appendOutputEvent({
      type: "run.started",
      ts: new Date().toISOString(),
      run_id: id,
      mode,
      repo: key,
      head_sha: head,
      profile: "standard",
      scope: "full",
      ...(recorded
        ? {
            rerun: {
              chunks: [
                withManifestDigest({
                  version: 2 as const,
                  source: {
                    repo: key,
                    mode,
                    head_sha: head,
                    base_sha: head,
                    changed_files: ["a.ts"],
                    hunks: [
                      {
                        file: "a.ts",
                        text: "@@ -0,0 +1 @@\n+export const a = 1;",
                        new_start: 1,
                        new_lines: 1,
                        added_lines: [1],
                      },
                    ],
                    snapshot: "fixture",
                    digest: "fixture",
                  },
                  chunk: { id: "chunk", index: 0, total: 1, files: ["a.ts"], other_files: [] },
                  rerun: { profile: "deep" as const, post: false as const },
                }),
              ],
            },
          }
        : {}),
      reason: "fixture",
      plan: {
        chunks: 0,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    complete(id);
  };
  seed();
  const input = {
    config,
    repo: dir,
    runId: "run",
    file: "a.ts",
    line: 1,
    commit,
    source: "human",
    externalRef: "https://never-fetch.invalid/comment",
    title: "Missed guard",
    reason: "Operator verified the missing guard",
    evidence: "a.ts:1 and offline test",
    statement: "Check the guard before accessing this value",
    state: db,
  };
  const context = await resolveLearningContext({ config, cwd: dir });
  return {
    dir,
    db,
    key,
    config,
    statePath,
    input,
    context,
    seed,
    complete,
    cleanup: async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
async function apply(f: Awaited<ReturnType<typeof fixture>>, proposal: unknown, confirm: string) {
  return applyMiss({ config: f.config, repo: f.dir, state: f.db, statePath: f.statePath, proposal, confirm });
}

test("final finding inventories fail closed on lost events, identities and terminal mismatches", async () => {
  for (const scenario of [
    "missing-event",
    "no-terminal",
    "duplicate-id",
    "duplicate-fingerprint",
    "missing-id",
    "missing-fingerprint",
    "terminal-count",
    "terminal-run",
    "terminal-status",
    "duplicate-terminal",
    "after-terminal",
    "failed",
  ]) {
    const f = await fixture(true);
    try {
      const finding: Finding = {
        id: "one",
        fingerprint: "a".repeat(40),
        source: "correctness",
        kind: "bug",
        severity: "high",
        file: "a.ts",
        line: 1,
        title: "existing",
        body: "existing",
        confidence: 1,
        verdict: "real",
      };
      const second = { ...finding, id: "two", fingerprint: "b".repeat(40) };
      f.complete("run", [finding, second]);
      const raw = new Database(f.statePath);
      try {
        const change = (type: string, field: string, value: string | number) =>
          raw
            .query(
              "UPDATE run_events SET event_json = json_set(event_json, ?, ?) WHERE run_id = 'run' AND json_extract(event_json, '$.type') = ?",
            )
            .run(field, value, type);
        if (scenario === "missing-event")
          raw
            .query(
              "DELETE FROM run_events WHERE run_id = 'run' AND json_extract(event_json, '$.finding.id') = 'two'",
            )
            .run();
        if (scenario === "no-terminal")
          raw
            .query(
              "DELETE FROM run_events WHERE run_id = 'run' AND json_extract(event_json, '$.type') = 'run.completed'",
            )
            .run();
        if (scenario === "duplicate-id") change("finding.added", "$.finding.id", "same");
        if (scenario === "duplicate-fingerprint")
          change("finding.added", "$.finding.fingerprint", "c".repeat(40));
        if (scenario === "missing-id" || scenario === "missing-fingerprint")
          raw
            .query(
              "UPDATE run_events SET event_json = json_remove(event_json, ?) WHERE run_id = 'run' AND json_extract(event_json, '$.type') = 'finding.added'",
            )
            .run(scenario === "missing-id" ? "$.finding.id" : "$.finding.fingerprint");
        if (scenario === "terminal-count") change("run.completed", "$.stats.findings_n", 1);
        if (scenario === "terminal-run") change("run.completed", "$.run_id", "other");
        if (scenario === "terminal-status") change("run.completed", "$.status", "partial");
        if (scenario === "failed") f.db.finishRun("run", { status: "failed" });
        if (scenario === "duplicate-terminal") {
          const terminal = f.db.listOutputEvents("run").at(-1);
          if (!terminal) throw new Error("missing terminal fixture");
          f.db.appendOutputEvent(terminal.event);
        }
        if (scenario === "after-terminal") {
          raw
            .query(
              "DELETE FROM run_events WHERE run_id = 'run' AND json_extract(event_json, '$.finding.id') = 'two'",
            )
            .run();
          f.db.appendOutputEvent({
            type: "finding.added",
            run_id: "run",
            ts: new Date().toISOString(),
            finding: second,
          });
        }
      } finally {
        raw.close();
      }
      await expect(proposeMiss({ ...f.input, distinct: ["one", "two"] })).rejects.toThrow();
      expect(await f.context.store.list()).toEqual([]);
    } finally {
      await f.cleanup();
    }
  }
});

test("oversized sink omission cannot authorize an incomplete PR dry-run inventory", async () => {
  const f = await fixture(true);
  try {
    const start = f.db.listOutputEvents("run")[0]?.event;
    if (start?.type !== "run.started") throw new Error("missing start fixture");
    const raw = new Database(f.statePath);
    raw.query("DELETE FROM run_events WHERE run_id = 'run'").run();
    raw.close();
    const warnings: string[] = [];
    const sink = new JsonEventSink({
      runId: "run",
      write: () => {},
      warn: (text) => warnings.push(text),
      persist: (event) => f.db.appendOutputEvent(event),
    });
    sink.emit(start);
    // The PR dry-run producer finishes state before emitting its final findings and terminal.
    f.db.finishRun("run", { status: "completed", findings_n: 1 });
    sink.emit({
      type: "finding.added",
      finding: {
        id: "oversized",
        fingerprint: "a".repeat(40),
        source: "correctness",
        kind: "bug",
        severity: "high",
        file: "a.ts",
        line: 1,
        title: "existing",
        body: "x".repeat(1024 * 1024),
        confidence: 1,
        verdict: "real",
      },
    });
    sink.emit({ type: "run.completed", stats: toOutputStats({ findings_n: 1 }), exit_code: 0 });
    expect(warnings.some((text) => text.includes("too large"))).toBe(true);
    expect(f.db.listOutputEvents("run").map(({ event }) => event.type)).toEqual([
      "run.started",
      "run.completed",
    ]);
    await expect(proposeMiss(f.input)).rejects.toThrow("incomplete saved final finding inventory");
  } finally {
    await f.cleanup();
  }
});

test("complete zero/positive local and PR dry-run inventories support partial status and revalidate apply", async () => {
  for (const pr of [false, true]) {
    const f = await fixture(pr);
    try {
      for (const status of ["completed", "partial"] as const) {
        f.complete("run", [], status);
        expect((await proposeMiss(f.input)).distinct_from).toEqual([]);
        const finding: Finding = {
          id: "near",
          fingerprint: "a".repeat(40),
          source: "correctness",
          kind: "bug",
          severity: "high",
          file: "a.ts",
          line: 1,
          title: "existing",
          body: "existing",
          confidence: 1,
          verdict: "real",
        };
        const id = status;
        f.seed(id);
        f.complete(id, [finding], status);
        await expect(proposeMiss({ ...f.input, runId: id })).rejects.toThrow("--distinct");
        const p = await proposeMiss({ ...f.input, runId: id, distinct: [finding.id] });
        expect(p.run.status).toBe(status);
        const raw = new Database(f.statePath);
        raw
          .query(
            "DELETE FROM run_events WHERE run_id = ? AND json_extract(event_json, '$.type') = 'finding.added'",
          )
          .run(id);
        raw.close();
        await expect(apply(f, p, p.digest)).rejects.toThrow("incomplete saved final finding inventory");
        expect(await f.context.store.list()).toEqual([]);
      }
    } finally {
      await f.cleanup();
    }
  }
});
test("listing shares remote identity across real worktrees; apply remains checkout-bound", async () => {
  const f = await fixture(true);
  try {
    const other = join(f.dir, "other-checkout");
    const child = Bun.spawnSync(["git", "worktree", "add", "--detach", other, f.input.commit], {
      cwd: f.dir,
    });
    expect(child.exitCode).toBe(0);
    expect(await safeRepoKey(other)).toBe(f.key);
    expect((await listMisses({ config: f.config, repo: other, statePath: f.statePath })).records).toEqual([]);
    const p = await proposeMiss(f.input);
    const first = await apply(f, p, p.digest);
    const q = await proposeMiss({ ...f.input, repo: other });
    await expect(
      applyMiss({
        config: f.config,
        repo: other,
        state: f.db,
        statePath: f.statePath,
        proposal: p,
        confirm: p.digest,
      }),
    ).rejects.toThrow("repository mismatch");
    await applyMiss({
      config: f.config,
      repo: other,
      state: f.db,
      statePath: f.statePath,
      proposal: q,
      confirm: q.digest,
    });
    for (const repo of [f.dir, other]) {
      expect(
        (await listMisses({ config: f.config, repo, statePath: f.statePath })).records
          .map((r) => r.proposal.repo)
          .sort(),
      ).toEqual([f.dir, other].sort());
    }
    const record = JSON.parse(await readFile(first.record, "utf8"));
    const { digest: _digest, ...content } = p;
    const wrong = { ...content, repoKey: "wrong/repo" };
    const digest = missDigest(wrong);
    await rm(first.record);
    const wrongPath = join(dirname(first.record), `${digest}.json`);
    await writeFile(wrongPath, JSON.stringify({ ...record, proposal: { ...wrong, digest } }));
    await expect(listMisses({ config: f.config, repo: other, statePath: f.statePath })).rejects.toThrow(
      "binding mismatch",
    );
    await writeFile(wrongPath, "{}");
    await expect(listMisses({ config: f.config, repo: other, statePath: f.statePath })).rejects.toThrow();
  } finally {
    await f.cleanup();
  }
});

test("complete events survive bounded instance stats and true-or-absent flags", async () => {
  const f = await fixture();
  try {
    for (const scenario of [
      "known",
      "normal",
      "failure",
      "candidate",
      "missing-event",
      "missing-identity",
      "missing-output",
      "capped-outputs",
    ]) {
      const count =
        scenario === "known" || scenario === "normal" ? 2 : scenario === "capped-outputs" ? 1001 : 800;
      f.seed(scenario, "branch", f.input.commit, true);
      const instances = Array.from({ length: count }, (_, i) => ({
        reviewer: "correctness" as const,
        chunk: 0,
        sample: i + 1,
        tokens_est: 0,
        kind: "ordinary" as const,
        chunk_id: "chunk",
        task_id: `${scenario}-${i}`,
        model: "m".repeat(200),
        ...(scenario !== "normal" && i === count - 1 ? { timed_out: true, finalized_after_cap: true } : {}),
      }));
      f.db.finishRun(scenario, { status: "completed", findings_n: 0, tasks_total: count, instances });
      if (count > 2) expect(f.db.getRun(scenario)?.instances.length).toBeLessThan(count);
      for (const [i, task] of instances.entries()) {
        if (scenario === "missing-event" && i === count - 1) continue;
        f.db.appendOutputEvent({
          type: "task.completed",
          ts: new Date().toISOString(),
          run_id: scenario,
          reviewer: task.reviewer,
          chunk: 0,
          sample: task.sample,
          kind: task.kind,
          chunk_id: task.chunk_id,
          ...(scenario === "missing-identity" && i === count - 1 ? {} : { task_id: task.task_id }),
          duration_ms: 0,
          findings_n: 0,
          completed: i + 1,
          total: count,
          remaining_est_ms: 0,
          ...(scenario !== "normal" && i === count - 1 ? { timed_out: true, finalized_after_cap: true } : {}),
          ...(scenario === "failure" && i === count - 1 ? { failed: true } : {}),
        });
        if (scenario === "missing-output" && i === count - 1) continue;
        f.db.putReviewerOutput(scenario, task.task_id, {
          text: "[]",
          candidate_count: scenario === "candidate" && i === count - 1 ? 1 : 0,
        });
      }
      f.complete(scenario);
      const diagnosis = (await proposeMiss({ ...f.input, runId: scenario })).diagnosis;
      if (scenario === "missing-event" || scenario === "missing-identity") {
        expect(diagnosis).toMatchObject({
          indicator: "unknown",
          matching_task_failures: null,
          timed_out: null,
          capped: null,
          retained_candidates: null,
          output_mentions_path: null,
        });
      } else {
        expect(diagnosis).toMatchObject({
          matching_task_failures: scenario === "failure" ? 1 : 0,
          timed_out: scenario === "normal" ? 0 : 1,
          capped: scenario === "normal" ? 0 : 1,
          retained_candidates: ["missing-output", "capped-outputs"].includes(scenario)
            ? null
            : scenario === "candidate"
              ? 1
              : 0,
          output_mentions_path: ["missing-output", "capped-outputs"].includes(scenario) ? null : false,
        });
        expect(diagnosis.indicator).toBe(
          scenario === "failure"
            ? "task-failure"
            : ["candidate", "missing-output", "capped-outputs"].includes(scenario)
              ? "unknown"
              : "no-recorded-candidate",
        );
      }
    }
  } finally {
    await f.cleanup();
  }
});

test("retained output truncation cannot establish candidate or path absence", async () => {
  const f = await fixture();
  try {
    for (const scenario of ["truncated-zero", "truncated-positive", "complete-zero", "complete-positive"]) {
      f.seed(scenario, "branch", f.input.commit, true);
      f.db.finishRun(scenario, { status: "completed", findings_n: 0, tasks_total: 1 });
      f.db.appendOutputEvent({
        type: "task.completed",
        ts: new Date().toISOString(),
        run_id: scenario,
        reviewer: "correctness",
        chunk: 0,
        sample: 1,
        kind: "ordinary",
        chunk_id: "chunk",
        task_id: "target",
        duration_ms: 0,
        findings_n: 0,
        completed: 1,
        total: 1,
        remaining_est_ms: 0,
      });
      f.db.putReviewerOutput(scenario, "target", {
        text: scenario.startsWith("complete")
          ? scenario === "complete-positive"
            ? "a.ts"
            : "[]"
          : `${scenario === "truncated-positive" ? "a.ts " : ""}${"x".repeat(17000)}`,
        candidate_count: 0,
      });
      f.complete(scenario);
      expect((await proposeMiss({ ...f.input, runId: scenario })).diagnosis).toMatchObject({
        indicator:
          scenario === "complete-positive"
            ? "mentioned-in-output-not-final"
            : scenario === "complete-zero"
              ? "no-recorded-candidate"
              : "unknown",
        retained_candidates: scenario.startsWith("complete") ? 0 : null,
        output_mentions_path: scenario.startsWith("complete") ? scenario === "complete-positive" : null,
      });
    }
  } finally {
    await f.cleanup();
  }
});

test("task inventories map all tasks to recorded chunks without widening target aggregates", async () => {
  const f = await fixture();
  try {
    for (const scenario of ["unknown-chunk", "other-chunk", "unavailable-chunk"]) {
      f.seed(scenario, "branch", f.input.commit, true);
      const original = f.db.listOutputEvents.bind(f.db);
      f.db.listOutputEvents = (id, options) =>
        original(id, options).map((row) => {
          const event = row.event;
          if (event.type !== "run.started") return row;
          const ref = event.rerun?.chunks[0];
          if (!ref || "unavailable" in ref || ref.version !== 2) throw new Error("missing recorded fixture");
          const inputRef = "a".repeat(64);
          const other =
            scenario === "unavailable-chunk"
              ? {
                  version: 3 as const,
                  input_ref: inputRef,
                  chunk_id: "other",
                  digest: rerunManifestV3Digest(inputRef, "other"),
                }
              : withManifestDigest({
                  ...ref,
                  chunk: { ...ref.chunk, id: "other", files: ["src/x/a.ts"] },
                  source: {
                    ...ref.source,
                    changed_files: ["src/x/a.ts"],
                    hunks: ref.source.hunks.map((hunk) => ({ ...hunk, file: "src/x/a.ts" })),
                  },
                });
          return { ...row, event: { ...event, rerun: { chunks: [ref, other] } } };
        });
      try {
        f.db.finishRun(scenario, { status: "completed", findings_n: 0, tasks_total: 2 });
        for (const i of [0, 1]) {
          f.db.appendOutputEvent({
            type: "task.completed",
            ts: new Date().toISOString(),
            run_id: scenario,
            reviewer: "correctness",
            chunk: i,
            sample: 1,
            kind: i === 0 ? "body" : "file-level",
            chunk_id: i === 0 ? "chunk" : scenario === "unknown-chunk" ? "dropped" : "other",
            task_id: `task-${i}`,
            duration_ms: 0,
            findings_n: 0,
            completed: i + 1,
            total: 2,
            remaining_est_ms: 0,
            ...(i === 1 ? { failed: true, timed_out: true, finalized_after_cap: true } : {}),
          });
          f.db.putReviewerOutput(scenario, `task-${i}`, {
            text: i === 0 ? "[]" : "a.ts",
            candidate_count: i,
          });
        }
        f.complete(scenario);
        const known = scenario === "other-chunk";
        expect((await proposeMiss({ ...f.input, runId: scenario })).diagnosis).toMatchObject({
          in_recorded_scope: "yes",
          indicator: known ? "no-recorded-candidate" : "unknown",
          matching_task_failures: known ? 0 : null,
          timed_out: known ? 0 : null,
          capped: known ? 0 : null,
          retained_candidates: known ? 0 : null,
          output_mentions_path: known ? false : null,
        });
      } finally {
        f.db.listOutputEvents = original;
      }
    }
  } finally {
    await f.cleanup();
  }
});

test("bounded immutable excerpts prioritize reported lines and label target truncation", async () => {
  const f = await fixture();
  try {
    const normal = await proposeMiss(f.input);
    expect(normal.snapshot.excerpt).toBe("export const a = 1;\nexport const b = 2;");
    expect((await proposeMiss({ ...f.input, file: "src/x/a.ts" })).snapshot.excerpt).toBe(
      "export const nested = 1;",
    );
    for (const scenario of ["long-context", "long-target"]) {
      const source =
        scenario === "long-context"
          ? `${"previous".repeat(2000)}\nreported Bearer secret-token\nafter\n`
          : `before\nreported ${"x".repeat(13000)}\nlast reported line\nafter\n`;
      await writeFile(join(f.dir, "a.ts"), source);
      const git = (...args: string[]) => {
        const child = Bun.spawnSync(["git", ...args], { cwd: f.dir });
        expect(child.exitCode).toBe(0);
        return child.stdout.toString().trim();
      };
      git("add", "a.ts");
      git("commit", "-m", scenario);
      const commit = git("rev-parse", "HEAD");
      f.seed(scenario, "branch", commit);
      const endLine = scenario === "long-target" ? 3 : 2;
      const { snapshot } = await proposeMiss({ ...f.input, runId: scenario, commit, line: 2, endLine });
      expect(snapshot.excerpt.length).toBeLessThanOrEqual(12000);
      expect(snapshot.excerpt).toStartWith(`[Reported lines 2-${endLine}]\nreported `);
      if (scenario === "long-context") {
        expect(snapshot.excerpt).toContain("Bearer [REDACTED]");
        expect(snapshot.excerpt).not.toContain("secret-token");
        expect(snapshot.excerpt).not.toContain("[Reported range truncated]");
      } else {
        expect(snapshot.excerpt).toEndWith("\n[Reported range truncated]");
        expect(snapshot.excerpt).not.toContain("last reported line");
      }
    }
  } finally {
    await f.cleanup();
  }
});

test("deterministic no-write proposal; positive guidance; replay never resurrects", async () => {
  const f = await fixture(true);
  try {
    const before = await readFile(f.statePath);
    const beforeWal = await readFile(`${f.statePath}-wal`);
    const entries = await readdir(f.dir);
    const p = await proposeMiss(f.input);
    expect(await proposeMiss(f.input)).toEqual(p);
    expect(await readFile(f.statePath)).toEqual(before);
    expect(await readFile(`${f.statePath}-wal`)).toEqual(beforeWal);
    expect(await readdir(f.dir)).toEqual(entries);
    expect(p.diagnosis.in_recorded_scope).toBe("unknown");
    expect(p.diagnosis.retained_candidates).toBeNull();
    expect(p.run.pr).toBe(5);
    expect(p.repoKey).toBe("example/repo");
    const r = await apply(f, p, p.digest);
    expect(r).toMatchObject({ status: "committed", replay: false, learning_id: "L-0001", exitCode: 0 });
    const learnings = await f.context.store.matchMany(["a.ts"]);
    expect(learnings).toHaveLength(1);
    expect(learnings[0]).toMatchObject({
      kind: "rule",
      scope: "file",
      pattern: "a.ts",
      source: { pr: 5, thread: `miss:${p.digest}`, author: "local", origin: "cli" },
    });
    expect(await f.context.store.matchMany(["other.ts"])).toEqual([]);
    expect(renderLearnings(learnings)).toContain(f.input.statement);
    const filtered = await filterFindings({
      repoKey: f.key,
      cwd: f.dir,
      posted: new Set(),
      learnings,
      inDiff: () => true,
      findings: [
        {
          id: "new",
          source: "correctness",
          kind: "bug",
          severity: "high",
          file: "a.ts",
          line: 1,
          title: "real",
          body: "real",
          confidence: 1,
          verdict: "real",
        },
      ],
    });
    expect(filtered.suppressed).toEqual([]);
    expect(filtered.suppressedByOutcome).toEqual([]);
    expect(filtered.findings).toHaveLength(1);
    expect(f.db.rejectedFingerprints(f.key).size).toBe(0);
    expect(f.db.listTuiFindings("run")).toEqual([]);
    expect(await readFile(f.statePath)).toEqual(before);
    expect(await readFile(`${f.statePath}-wal`)).toEqual(beforeWal);
    expect((await apply(f, p, p.digest)).replay).toBe(true);
    await f.context.store.remove("L-0001");
    expect((await apply(f, p, p.digest)).replay).toBe(true);
    expect(await f.context.store.list()).toEqual([]);
    const listed = await listMisses({ config: f.config, repo: f.dir, statePath: f.statePath });
    expect(listed.records[0]?.proposal.external).toEqual(p.external);
  } finally {
    await f.cleanup();
  }
});

test("record-only and half-applied adoption", async () => {
  const f = await fixture();
  try {
    const { statement: _statement, ...input } = f.input;
    const p = await proposeMiss(input);
    expect(p.candidate).toBeUndefined();
    expect((await apply(f, p, p.digest)).learning_id).toBeNull();
    expect(await f.context.store.list()).toEqual([]);
    const q = await proposeMiss(f.input);
    if (!q.candidate) throw new Error("missing fixture candidate");
    await f.context.store.addLearning({
      ...q.candidate,
      source: { pr: 0, thread: `miss:${q.digest}`, author: "local", origin: "cli" },
    });
    await f.context.store.recordHits(["L-0001"]);
    const before = await readFile(f.context.store.path);
    expect((await apply(f, q, q.digest)).learning_id).toBe("L-0001");
    expect(await f.context.store.list()).toHaveLength(1);
    expect(await readFile(f.context.store.path)).toEqual(before);
  } finally {
    await f.cleanup();
  }
});

for (const binding of [{ rule_id: "guard-check" }, { rule_id: "guard-check", aliases: ["former-guard"] }]) {
  test(`half-applied adoption rejects changed rule bindings ${JSON.stringify(binding)}`, async () => {
    const f = await fixture();
    try {
      const p = await proposeMiss(f.input);
      if (!p.candidate) throw new Error("missing fixture candidate");
      const learning = await f.context.store.addLearning({
        ...p.candidate,
        source: { pr: 0, thread: `miss:${p.digest}`, author: "local", origin: "cli" },
      });
      expect(
        await f.context.store.updateIfUnchanged(learning.id, learningRecordHash(learning), binding),
      ).toBe(true);
      const before = await readFile(f.context.store.path);
      const stateBefore = await readFile(f.statePath);
      const learningsBefore = await f.context.store.list();
      await expect(apply(f, p, p.digest)).rejects.toThrow("half-applied learning conflict");
      expect(await readFile(f.context.store.path)).toEqual(before);
      expect(await f.context.store.list()).toEqual(learningsBefore);
      expect(await readFile(f.statePath)).toEqual(stateBefore);
      expect((await listMisses({ config: f.config, repo: f.dir, statePath: f.statePath })).records).toEqual(
        [],
      );
    } finally {
      await f.cleanup();
    }
  });
}

test("exact overlap assertions, tampering, stale identity and unsafe inputs", async () => {
  const f = await fixture();
  try {
    const finding: Finding = {
      id: "near",
      fingerprint: "a".repeat(40),
      source: "correctness",
      kind: "bug",
      severity: "high",
      file: "a.ts",
      line: 2,
      title: "existing",
      body: "existing",
      confidence: 1,
      verdict: "real",
    };
    f.complete("run", [finding]);
    await expect(proposeMiss(f.input)).rejects.toThrow("--distinct");
    await expect(proposeMiss({ ...f.input, distinct: ["stale"] })).rejects.toThrow("--distinct");
    const input = { ...f.input, distinct: ["near"] };
    const p = await proposeMiss(input);
    expect(p.distinct_from).toEqual([
      {
        id: "near",
        fingerprint: finding.fingerprint ?? null,
        emitted: { file: "a.ts", line: 2 },
        posted: null,
      },
    ]);
    await expect(apply(f, p, "no")).rejects.toThrow("--confirm");
    expect(() => parseMissProposal({ ...p, reason: "tampered" })).toThrow("digest");
    for (const changes of [
      { file: "../a.ts" },
      { file: "a*.ts" },
      { file: "--help" },
      { line: 0 },
      { line: 99 },
      { endLine: 0 },
      { commit: "HEAD" },
      { commit: "b".repeat(40) },
      { runId: "absent" },
      { title: "\0bad" },
      { evidence: "x".repeat(8001) },
    ]) {
      await expect(proposeMiss({ ...input, ...changes })).rejects.toThrow();
    }
    f.seed("mutable", "scan");
    await expect(proposeMiss({ ...input, runId: "mutable" })).rejects.toThrow("immutable");
    const { digest: _digest, ...content } = p;
    const forged = { ...content, snapshot: { ...p.snapshot, blob_oid: "c".repeat(40) } };
    await expect(apply(f, { ...forged, digest: missDigest(forged) }, missDigest(forged))).rejects.toThrow(
      "identity changed",
    );
    const file = join(f.dir, "proposal.json");
    await writeFile(file, JSON.stringify(p));
    expect(await readMissProposal(file)).toEqual(p);
    await symlink(file, join(f.dir, "link.json"));
    await expect(readMissProposal(join(f.dir, "link.json"))).rejects.toThrow();
    await writeFile(file, "x".repeat(65537));
    await expect(readMissProposal(file)).rejects.toThrow("bounded");
  } finally {
    await f.cleanup();
  }
});

test("miss CLI JSON errors are single envelopes without provider construction", async () => {
  for (const command of ["propose-miss", "apply-miss", "list-misses"]) {
    const child = Bun.spawnSync([process.execPath, "src/cli/index.ts", "learnings", command, "--json"], {
      cwd: process.cwd(),
      env: process.env,
    });
    expect(child.exitCode).not.toBe(0);
    const envelope = JSON.parse(child.stdout.toString());
    expect(envelope.version).toBe(1);
    expect(envelope.status).toBe("failed");
    expect(child.stderr.toString()).toBe("");
  }
});

test("recorded new-side membership refuses old-side or unrelated locations", async () => {
  const f = await fixture();
  try {
    f.seed("scoped", "branch", f.input.commit, true);
    const input = { ...f.input, runId: "scoped" };
    expect((await proposeMiss(input)).diagnosis.in_recorded_scope).toBe("yes");
    await expect(proposeMiss({ ...input, line: 2 })).rejects.toThrow("new-side diff");
    await expect(proposeMiss({ ...input, line: 1, endLine: 2 })).rejects.toThrow("new-side diff");
    const original = f.db.listOutputEvents.bind(f.db);
    f.db.listOutputEvents = (id, options) =>
      original(id, options).map((row) => ({
        ...row,
        event:
          row.event.type === "run.started" && row.event.rerun
            ? {
                ...row.event,
                rerun: {
                  chunks: row.event.rerun.chunks.map((ref) =>
                    "version" in ref && ref.version === 2
                      ? withManifestDigest({
                          ...ref,
                          source: {
                            ...ref.source,
                            hunks: [
                              {
                                file: "a.ts",
                                text: "@@ -1 +1,0 @@\n-export const a = 1;",
                                new_start: 1,
                                new_lines: 0,
                                added_lines: [],
                              },
                            ],
                          },
                        })
                      : ref,
                  ),
                },
              }
            : row.event,
      }));
    await expect(proposeMiss(input)).rejects.toThrow("new-side diff");
    f.db.listOutputEvents = original;
  } finally {
    await f.cleanup();
  }
});

test("corrupt or unsupported inline manifests contribute no scope or task evidence", async () => {
  for (const scenario of ["tampered-hunks", "tampered-files", "unsupported-version", "mixed"]) {
    const f = await fixture();
    try {
      f.seed("scoped", "branch", f.input.commit, true);
      const original = f.db.listOutputEvents.bind(f.db);
      f.db.listOutputEvents = (id, options) =>
        original(id, options).map((row) => {
          const event = row.event;
          if (event.type !== "run.started") return row;
          const ref = event.rerun?.chunks[0];
          if (!ref || "unavailable" in ref || ref.version !== 2) throw new Error("missing recorded fixture");
          // Keep the original digest: these changes must invalidate all inline scope evidence.
          const corrupt =
            scenario === "unsupported-version"
              ? ({ ...ref, version: 99 } as unknown as ChunkRerunManifest)
              : scenario === "tampered-files"
                ? { ...ref, chunk: { ...ref.chunk, files: ["src/x/a.ts"] } }
                : {
                    ...ref,
                    source: {
                      ...ref.source,
                      hunks: ref.source.hunks.map((hunk) => ({ ...hunk, new_start: 2 })),
                    },
                  };
          const other = withManifestDigest({
            ...ref,
            chunk: { ...ref.chunk, id: "other", files: ["src/x/a.ts"] },
            source: {
              ...ref.source,
              changed_files: ["src/x/a.ts"],
              hunks: ref.source.hunks.map((hunk) => ({ ...hunk, file: "src/x/a.ts" })),
            },
          });
          return {
            ...row,
            event: { ...event, rerun: { chunks: scenario === "mixed" ? [other, corrupt] : [corrupt] } },
          };
        });
      f.db.finishRun("scoped", { status: "completed", findings_n: 0, tasks_total: 1 });
      f.db.appendOutputEvent({
        type: "task.completed",
        ts: new Date().toISOString(),
        run_id: "scoped",
        reviewer: "correctness",
        chunk: 0,
        sample: 1,
        kind: "ordinary",
        chunk_id: "chunk",
        task_id: "target",
        duration_ms: 0,
        findings_n: 0,
        completed: 1,
        total: 1,
        remaining_est_ms: 0,
        failed: true,
        timed_out: true,
        finalized_after_cap: true,
      });
      f.db.putReviewerOutput("scoped", "target", { text: "a.ts", candidate_count: 1 });
      f.complete("scoped");
      const input = {
        ...f.input,
        runId: "scoped",
        ...(scenario === "tampered-files" ? { file: "src/x/a.ts" } : {}),
      };
      // A forged hunk must neither refuse the original line nor establish its new line.
      for (const line of scenario === "tampered-hunks" ? [1, 2] : [1]) {
        expect((await proposeMiss({ ...input, line })).diagnosis).toMatchObject({
          in_recorded_scope: "unknown",
          indicator: "unknown",
          matching_task_failures: null,
          timed_out: null,
          capped: null,
          retained_candidates: null,
          output_mentions_path: null,
        });
      }
      f.db.listOutputEvents = original;
    } finally {
      await f.cleanup();
    }
  }
});

test("record listing rejects corruption and symlink records", async () => {
  const f = await fixture();
  try {
    const p = await proposeMiss(f.input);
    const r = await apply(f, p, p.digest);
    await writeFile(r.record, "{}");
    await expect(listMisses({ config: f.config, repo: f.dir, statePath: f.statePath })).rejects.toThrow();
    await rm(r.record);
    const target = join(f.dir, "external.json");
    await writeFile(target, "{}");
    await symlink(target, r.record);
    await expect(apply(f, p, p.digest)).rejects.toThrow();
    await expect(listMisses({ config: f.config, repo: f.dir, statePath: f.statePath })).rejects.toThrow();
  } finally {
    await f.cleanup();
  }
});

test("multibyte near-limit proposals fit pretty files and records before mutation", async () => {
  const f = await fixture();
  try {
    const base = await proposeMiss(f.input);
    const make = (n: number) => {
      const { digest: _, ...content } = base;
      const value = {
        ...content,
        evidence: "界".repeat(8000),
        reason: "界".repeat(2000),
        external: { ...content.external, ref: "界".repeat(2000) },
        distinct_from: Array.from({ length: n }, (_, i) => ({
          id: `id-${i}-${"界".repeat(40)}`,
          fingerprint: null,
          emitted: null,
          posted: null,
        })),
      };
      return { ...value, digest: missDigest(value) };
    };
    let n = 0;
    while (true) {
      try {
        parseMissProposal(make(n + 1));
        n++;
      } catch {
        break;
      }
    }
    const largest = parseMissProposal(make(n));
    expect(Buffer.byteLength(serializeMissReservation(largest, "2000-01-01T00:00:00.000Z"))).toBeGreaterThan(
      65000,
    );
    expect(() => parseMissProposal(make(n + 1))).toThrow("too large");
    const stamp = "2000-01-01T00:00:00.000Z";
    expect(Buffer.byteLength(serializeMissReservation(largest, stamp))).toBeLessThanOrEqual(65536);
    const overflow = make(n + 1);
    expect(Buffer.byteLength(`${JSON.stringify(overflow, null, 2)}\n`)).toBeLessThanOrEqual(65536);
    const entriesBefore = await readdir(f.dir);
    await expect(apply(f, overflow, overflow.digest)).rejects.toThrow("reservation too large");
    expect(await readdir(f.dir)).toEqual(entriesBefore);
    const legacy = parseMissProposal(overflow, { reservation: false });
    const dir = join(f.dir, "missed-findings", encodeRepoKey(f.key));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${legacy.digest}.json`), serializeMissRecord(legacy, "L-0001", stamp));
    expect(
      (await listMisses({ config: f.config, repo: f.dir, statePath: f.statePath })).records[0]?.proposal,
    ).toEqual(legacy);
    const { statement: _statement, ...recordOnly } = f.input;
    const unrelated = await proposeMiss(recordOnly);
    expect((await apply(f, unrelated, unrelated.digest)).status).toBe("committed");
    await rm(dir, { recursive: true });
    const nearFile = join(f.dir, "near-limit.json");
    await writeFile(nearFile, `${JSON.stringify(largest, null, 2)}\n`);
    expect(await readMissProposal(nearFile)).toEqual(largest);
    // Use large authentic snapshot evidence for apply, not invented distinctness identities.
    const source = "界".repeat(12000);
    await writeFile(join(f.dir, "a.ts"), source);
    const git = (...args: string[]) => {
      const p = Bun.spawnSync(["git", ...args], { cwd: f.dir });
      expect(p.exitCode).toBe(0);
      return p.stdout.toString().trim();
    };
    git("add", "a.ts");
    git("commit", "-m", "large");
    const commit = git("rev-parse", "HEAD");
    f.seed("large", "branch", commit);
    const p = await proposeMiss({
      ...f.input,
      runId: "large",
      commit,
      evidence: "界".repeat(7000),
      reason: "界".repeat(1000),
    });
    expect(Buffer.byteLength(JSON.stringify(p))).toBeGreaterThan(60000);
    const file = join(f.dir, "large.json");
    await writeFile(file, `${JSON.stringify(p, null, 2)}\n`);
    const read = await readMissProposal(file);
    expect((await apply(f, read, read.digest)).learning_id).toBe("L-0001");
    expect(
      (await listMisses({ config: f.config, repo: f.dir, statePath: f.statePath })).records,
    ).toHaveLength(1);
    const { digest: _, ...content } = p;
    const oversized = {
      ...content,
      evidence: "界".repeat(8000),
      reason: "界".repeat(2000),
      external: { ...p.external, ref: "界".repeat(2000) },
    };
    const bad = { ...oversized, digest: missDigest(oversized) };
    const before = await readFile(f.context.store.path);
    await expect(apply(f, bad, bad.digest)).rejects.toThrow("too large");
    await writeFile(file, `${JSON.stringify(bad, null, 2)}\n`);
    await expect(readMissProposal(file)).rejects.toThrow();
    expect(await readFile(f.context.store.path)).toEqual(before);
  } finally {
    await f.cleanup();
  }
});

test("default state path accepts symlink parent and learning parent; owned dirs refuse links", async () => {
  const f = await fixture();
  const old = process.env.REVU_STATE_PATH;
  try {
    await symlink(f.dir, join(f.dir, "state-parent"));
    process.env.REVU_STATE_PATH = join(f.dir, "state-parent", "state.db");
    await mkdir(join(f.dir, "learning-target"));
    await symlink(join(f.dir, "learning-target"), join(f.dir, ".revu"));
    const p = await proposeMiss(f.input);
    const r = await applyMiss({ config: f.config, repo: f.dir, proposal: p, confirm: p.digest });
    expect(r.status).toBe("committed");
    expect((await listMisses({ config: f.config, repo: f.dir })).records).toHaveLength(1);
    const keyDir = dirname(r.record);
    await rm(keyDir, { recursive: true });
    await symlink(join(f.dir, "learning-target"), keyDir);
    await expect(apply(f, p, p.digest)).rejects.toThrow("symlinks");
    await expect(listMisses({ config: f.config, repo: f.dir, statePath: f.statePath })).rejects.toThrow(
      "symlinks",
    );
    await rm(keyDir);
    await rm(dirname(keyDir), { recursive: true });
    await symlink(join(f.dir, "learning-target"), dirname(keyDir));
    await expect(apply(f, p, p.digest)).rejects.toThrow("symlinks");
  } finally {
    if (old === undefined) delete process.env.REVU_STATE_PATH;
    else process.env.REVU_STATE_PATH = old;
    await f.cleanup();
  }
});

test("nested immutable snapshots, absent-file scope and missing retained inputs", async () => {
  const f = await fixture();
  try {
    f.seed("scoped", "branch", f.input.commit, true);
    const p = await proposeMiss({ ...f.input, runId: "scoped", file: "src/x/a.ts" });
    expect(p.snapshot.excerpt).toContain("nested = 1");
    expect(p.diagnosis.indicator).toBe("out-of-scope");
    expect(p.diagnosis.limitations).toContain("original unfiltered diff");
    await writeFile(join(f.dir, "src/x/a.ts"), "checkout differs\n");
    expect((await proposeMiss({ ...f.input, file: "src/x/a.ts" })).snapshot.excerpt).toContain("nested = 1");
    const q = await proposeMiss(f.input);
    expect(q.diagnosis.in_recorded_scope).toBe("unknown");
    expect(q.diagnosis.retained_candidates).toBeNull();
    expect(q.diagnosis.output_mentions_path).toBeNull();
    const original = f.db.listOutputEvents.bind(f.db);
    const inputRef = "a".repeat(64);
    f.db.listOutputEvents = (id, options) =>
      original(id, options).map((row) => ({
        ...row,
        event:
          row.event.type === "run.started"
            ? {
                ...row.event,
                rerun: {
                  chunks: [
                    {
                      version: 3 as const,
                      input_ref: inputRef,
                      chunk_id: "expired",
                      digest: rerunManifestV3Digest(inputRef, "expired"),
                    },
                  ],
                },
              }
            : row.event,
      }));
    const expired = await proposeMiss(f.input);
    expect(expired.diagnosis.in_recorded_scope).toBe("unknown");
    expect(expired.diagnosis.retained_candidates).toBeNull();
    expect(expired.diagnosis.matching_task_failures).toBeNull();
    f.db.listOutputEvents = original;
  } finally {
    await f.cleanup();
  }
});

test("running runs and incomplete incremental PR comparisons refuse", async () => {
  const f = await fixture(true);
  try {
    f.db.startRun({ id: "running", repo: f.key, mode: "pr", pr: 5 });
    await expect(proposeMiss({ ...f.input, runId: "running" })).rejects.toThrow("running");
    const original = f.db.listOutputEvents.bind(f.db);
    f.db.listOutputEvents = (id, options) =>
      original(id, options).map((row) => ({
        ...row,
        event: row.event.type === "run.started" ? { ...row.event, scope: "incremental" as const } : row.event,
      }));
    await expect(proposeMiss(f.input)).rejects.toThrow("incomplete incremental PR comparison");
    f.db.listOutputEvents = original;
  } finally {
    await f.cleanup();
  }
});

test("listing ignores only atomic temp regular files and bounds total enumeration", async () => {
  const f = await fixture();
  try {
    const p = await proposeMiss(f.input);
    const r = await apply(f, p, p.digest);
    const dir = dirname(r.record);
    const temp = (i: number) =>
      join(dir, `.${p.digest}.json.123.${i}.12345678-1234-1234-1234-123456789abc.tmp`);
    await writeFile(temp(0), "partial");
    expect(
      (await listMisses({ config: f.config, repo: f.dir, statePath: f.statePath })).records,
    ).toHaveLength(1);
    const unknown = join(dir, ".unknown.tmp");
    await writeFile(unknown, "partial");
    await expect(listMisses({ config: f.config, repo: f.dir, statePath: f.statePath })).rejects.toThrow(
      "unexpected",
    );
    await rm(unknown);
    await rm(temp(0));
    await symlink(r.record, temp(0));
    await expect(listMisses({ config: f.config, repo: f.dir, statePath: f.statePath })).rejects.toThrow(
      "unexpected",
    );
    await rm(temp(0));
    for (let i = 0; i < 2000; i++) await writeFile(temp(i), "partial");
    await expect(listMisses({ config: f.config, repo: f.dir, statePath: f.statePath })).rejects.toThrow(
      "2000 total",
    );
  } finally {
    await f.cleanup();
  }
});

test("actual apply/list CLI emits successful single JSON envelopes", async () => {
  const f = await fixture(true);
  try {
    const p = await proposeMiss(f.input);
    const file = join(f.dir, "proposal.json");
    const config = join(f.dir, "config.toml");
    await writeFile(file, `${JSON.stringify(p, null, 2)}\n`);
    await writeFile(config, `[[repos]]\npath = ${JSON.stringify(f.dir)}\nlearnings = "repo"\n`);
    for (const args of [["apply-miss", file, "--confirm", p.digest], ["list-misses"]]) {
      const child = Bun.spawnSync(
        [
          process.execPath,
          "src/cli/index.ts",
          "--config",
          config,
          "learnings",
          ...args,
          "--repo",
          f.dir,
          "--json",
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, REVU_STATE_PATH: f.statePath },
        },
      );
      expect(child.exitCode).toBe(0);
      expect(child.stderr.toString()).toBe("");
      const result = JSON.parse(child.stdout.toString());
      expect(result.status).toBe(args[0] === "apply-miss" ? "committed" : "listed");
      expect(result.exitCode).toBe(0);
    }
  } finally {
    await f.cleanup();
  }
});

test("fresh missing state parent lists empty without creating directories; apply still refuses", async () => {
  const f = await fixture();
  try {
    const statePath = join(f.dir, "no-state", "nested", "state.db");
    expect(await listMisses({ config: f.config, repo: f.dir, statePath })).toEqual({
      version: 1,
      status: "listed",
      records: [],
      pending: [],
      exitCode: 0,
    });
    const p = await proposeMiss(f.input);
    await expect(
      applyMiss({ config: f.config, repo: f.dir, state: f.db, statePath, proposal: p, confirm: p.digest }),
    ).rejects.toThrow("ENOENT");
    await expect(readdir(join(f.dir, "no-state"))).rejects.toThrow("ENOENT");
  } finally {
    await f.cleanup();
  }
});

for (const outcome of ["open", "accepted", "rejected", "fixed"] as const) {
  test(`posted ${outcome} overlaps require exact assertions and outcome drift refuses apply`, async () => {
    const f = await fixture(true);
    try {
      const fingerprint = "c".repeat(40);
      const finding: Finding & { fingerprint: string } = {
        id: "prior",
        fingerprint,
        source: "correctness",
        kind: "bug",
        severity: "high",
        file: "other.ts",
        line: 40,
        title: "prior",
        body: "prior",
        confidence: 1,
        verdict: "real",
      };
      f.seed("prior", "pr");
      f.db.recordSuccessfulPost({
        repo: f.key,
        pr: 5,
        head_sha: f.input.commit,
        summary_comment_id: "summary",
        run_id: "prior",
        findings: [{ finding, comment_id: "comment", thread_id: "thread" }],
      });
      f.db.updateFindingOutcome({ repo: f.key, pr: 5, fingerprint, outcome });
      // An unrelated prior open finding must not block a full saved run.
      expect((await proposeMiss(f.input)).distinct_from).toEqual([]);
      f.db.updateFixCheckLocation({
        repo: f.key,
        pr: 5,
        fingerprint,
        current_path: "a.ts",
        current_line: 4,
        current_sha: f.input.commit,
      });
      await expect(proposeMiss(f.input)).rejects.toThrow("--distinct");
      await expect(proposeMiss({ ...f.input, distinct: [fingerprint, "extra"] })).rejects.toThrow(
        "--distinct",
      );
      const p = await proposeMiss({ ...f.input, distinct: [fingerprint] });
      expect(p.distinct_from).toEqual([
        {
          id: fingerprint,
          fingerprint,
          emitted: null,
          posted: { file: "other.ts", line: 40, current_path: "a.ts", current_line: 4, outcome },
        },
      ]);
      // This uses the real DB through its read-only connection too.
      const readonly = await StateDb.openReadOnly(f.statePath);
      try {
        expect(
          (await proposeMiss({ ...f.input, state: readonly, distinct: [fingerprint] })).distinct_from,
        ).toEqual(p.distinct_from);
      } finally {
        readonly.close();
      }
      f.db.updateFindingOutcome({
        repo: f.key,
        pr: 5,
        fingerprint,
        outcome: outcome === "accepted" ? "rejected" : "accepted",
      });
      await expect(apply(f, p, p.digest)).rejects.toThrow("saved miss identity changed");
    } finally {
      await f.cleanup();
    }
  });
}

test("original posted coordinates overlap, event fingerprint dedup and location drift", async () => {
  const f = await fixture(true);
  try {
    const fingerprint = "d".repeat(40);
    const finding: Finding & { fingerprint: string } = {
      id: "emitted-id",
      fingerprint,
      source: "correctness",
      kind: "bug",
      severity: "high",
      file: "a.ts",
      line: 2,
      title: "prior",
      body: "prior",
      confidence: 1,
      verdict: "real",
    };
    f.seed("prior", "pr");
    f.db.recordSuccessfulPost({
      repo: f.key,
      pr: 5,
      head_sha: f.input.commit,
      summary_comment_id: "summary",
      run_id: "prior",
      findings: [{ finding, comment_id: "comment", thread_id: "thread" }],
    });
    f.db.updateFixCheckLocation({
      repo: f.key,
      pr: 5,
      fingerprint,
      current_path: "renamed.ts",
      current_line: 80,
      current_sha: f.input.commit,
    });
    await expect(proposeMiss(f.input)).rejects.toThrow("--distinct");
    const prior = await proposeMiss({ ...f.input, distinct: [fingerprint] });
    expect(prior.distinct_from[0]?.posted).toMatchObject({
      file: "a.ts",
      line: 2,
      current_path: "renamed.ts",
      current_line: 80,
    });
    f.complete("run", [finding]);
    await expect(proposeMiss({ ...f.input, distinct: [fingerprint] })).rejects.toThrow("--distinct");
    const p = await proposeMiss({ ...f.input, distinct: [finding.id] });
    expect(p.distinct_from).toHaveLength(1);
    expect(p.distinct_from[0]).toMatchObject({
      id: finding.id,
      fingerprint,
      emitted: { file: "a.ts", line: 2 },
      posted: { file: "a.ts", line: 2 },
    });
    f.db.updateFixCheckLocation({
      repo: f.key,
      pr: 5,
      fingerprint,
      current_path: "renamed.ts",
      current_line: 81,
      current_sha: f.input.commit,
    });
    await expect(apply(f, p, p.digest)).rejects.toThrow("saved miss identity changed");
  } finally {
    await f.cleanup();
  }
});

test.each(["changes", "staged"])("branch storage cannot disguise mutable %s event mode", async (mode) => {
  const f = await fixture();
  try {
    const raw = new Database(f.statePath);
    try {
      raw
        .query(
          "UPDATE run_events SET event_json = json_set(event_json, '$.mode', ?) WHERE run_id = ? AND json_extract(event_json, '$.type') = 'run.started'",
        )
        .run(mode, "run");
    } finally {
      raw.close();
    }
    await expect(proposeMiss(f.input)).rejects.toThrow("saved run identity mismatch");
  } finally {
    await f.cleanup();
  }
});

test("shared recorded input references load once; failed reads remain retryable", async () => {
  const f = await fixture();
  const events = f.db.listOutputEvents.bind(f.db);
  const get = f.db.getRunInput.bind(f.db);
  try {
    const inputRef = "a".repeat(64);
    f.db.listOutputEvents = (id, options) =>
      events(id, options).map((row) => {
        if (row.event.type !== "run.started") return row;
        return {
          ...row,
          event: {
            ...row.event,
            rerun: {
              chunks: ["one", "two"].map((chunk_id) => ({
                version: 3 as const,
                input_ref: inputRef,
                chunk_id,
                digest: rerunManifestV3Digest(inputRef, chunk_id),
              })),
            },
          },
        };
      });
    for (const failFirst of [false, true]) {
      let reads = 0;
      f.db.getRunInput = () => {
        reads++;
        if (failFirst && reads === 1) throw new Error("transient read");
        return null;
      };
      await proposeMiss(f.input);
      expect(reads).toBe(failFirst ? 2 : 1);
    }
  } finally {
    f.db.listOutputEvents = events;
    f.db.getRunInput = get;
    await f.cleanup();
  }
});
