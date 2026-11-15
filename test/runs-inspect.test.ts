import { expect, spyOn, test } from "bun:test";
import { runRunsCommand } from "../src/cli/runs.ts";
import { runRunsInspectCommand } from "../src/cli/runs-inspect.ts";
import {
  buildRecordedRunInput,
  chunkReviewInput,
  recordedRunInputRef,
  rerunManifestV3Digest,
} from "../src/input/chunk.ts";
import { StateDb } from "../src/state/db.ts";
import type { ReviewInput } from "../src/types.ts";

test("recorded chunk membership is inspectable without source, prompts or finding events; corruption is explicit", async () => {
  const state = await StateDb.open(":memory:");
  const source: ReviewInput = {
    repo: "owner/repo",
    cwd: "/r",
    mode: "pr",
    pr: 98,
    base_sha: "a".repeat(40),
    head_sha: "b".repeat(40),
    changed_files: ["src/a.ts", "test/a.test.ts"],
    hunks: [
      {
        file: "src/a.ts",
        text: "@@ -1 +1 @@\n+PRIVATE SOURCE",
        new_start: 1,
        new_lines: 1,
        added_lines: [1],
      },
    ],
  };
  source.hunks.push({
    file: "test/a.test.ts",
    text: "@@ -1 +1 @@\n+PRIVATE TEST SOURCE",
    new_start: 1,
    new_lines: 1,
    added_lines: [1],
  });
  try {
    state.startRun({ id: "recorded", repo: "owner/repo", mode: "pr", pr: 98 });
    const chunks = chunkReviewInput(source, new Map(), { maxFiles: 12, maxDiffLines: 800 });
    const recorded = buildRecordedRunInput(chunks);
    state.putRunInput("recorded", recorded);
    const input_ref = recordedRunInputRef(recorded);
    state.appendOutputEvent({
      type: "run.started",
      ts: "2026-10-23T00:00:00.000Z",
      run_id: "recorded",
      mode: "pr",
      repo: "owner/repo",
      profile: "standard",
      reason: "manual",
      plan: {
        chunks: chunks.length,
        reviewers: ["correctness"],
        samples: { correctness: 1, guidelines: 1, security: 1 },
        review_runs: 1,
      },
      rerun: {
        chunks: chunks.map(({ chunk }) => ({
          version: 3,
          input_ref,
          chunk_id: chunk.id,
          digest: rerunManifestV3Digest(input_ref, chunk.id),
        })),
      },
    });
    let text = "";
    const inspect = () =>
      runRunsInspectCommand({
        state,
        runId: "recorded",
        stdout: (value) => {
          text = value;
        },
      });
    expect((await inspect()).exitCode).toBe(0);
    expect(text).toContain("src/a.ts");
    expect(text).toContain("test/a.test.ts");
    expect(text).not.toContain("PRIVATE SOURCE");
    expect(JSON.parse(text).chunks[0].chunk_id).toBe(chunks[0]?.chunk.id);
    const unavailable = spyOn(state, "getRunInput").mockImplementation(() => {
      throw new Error("secret raw database detail");
    });
    await inspect();
    expect(text).toContain("input-corrupt");
    expect(text).not.toContain("secret raw database detail");
    unavailable.mockRestore();
    const missing = spyOn(state, "getRunInput").mockReturnValue(null);
    await inspect();
    expect(text).toContain("input-not-recorded");
    missing.mockRestore();
    // Caller-owned injected state remains open and compatible with the old list path.
    expect((await runRunsCommand({ state, stdout: () => {}, stderr: () => {} })).exitCode).toBe(0);
  } finally {
    state.close();
  }
});

test("CLI exposes inspect and PR opt-in while keeping local capture out of scope", async () => {
  for (const args of [
    ["runs", "--help"],
    ["runs", "inspect", "--help"],
    ["pr", "--help"],
    ["commit", "--help"],
  ]) {
    const child = Bun.spawn([process.execPath, "src/cli/index.ts", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    if (args[0] === "pr") expect(output).toContain("--debug-artifacts");
    if (args[0] === "commit") expect(output).not.toContain("--debug-artifacts");
    if (args[1] === "inspect") expect(output).toContain("--include-output");
    if (args[0] === "runs" && args[1] !== "inspect") {
      expect(output).toContain("--days");
      expect(output).toContain("inspect");
    }
  }
});

test("inspection retains task lifecycle metadata with redacted reasons and exact event cap", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "events", repo: "owner/repo", mode: "branch" });
    for (const type of ["task.started", "task.skipped", "task.failed", "task.reused"] as const) {
      state.appendOutputEvent({
        type,
        run_id: "events",
        ts: "2026-10-23T00:00:00.000Z",
        task_id: type,
        reviewer: "correctness",
        chunk: 1,
        sample: 2,
        chunk_id: "chunk",
        reason: "Bearer private-reason",
      });
    }
    for (let i = 4; i < 1000; i++)
      state.appendOutputEvent({
        type: "run.skipped",
        run_id: "events",
        ts: "2026-10-23T00:00:00.000Z",
        reason: "not-selected",
      });
    let text = "";
    const pages = spyOn(state, "listOutputEvents");
    const inspect = () =>
      runRunsInspectCommand({
        state,
        runId: "events",
        stdout: (value) => {
          text = value;
        },
      });
    await inspect();
    let result = JSON.parse(text);
    expect(result.events.capped).toBe(false);
    expect(result.events.rows).toHaveLength(1000);
    for (const row of result.events.rows.slice(0, 4)) {
      expect(row).toMatchObject({
        task_id: row.type,
        reviewer: "correctness",
        chunk: 1,
        sample: 2,
        chunk_id: "chunk",
        reason: "Bearer [REDACTED]",
      });
    }
    expect(text).not.toContain("private-reason");
    state.appendOutputEvent({
      type: "run.skipped",
      run_id: "events",
      ts: "2026-10-23T00:00:00.000Z",
      reason: "overflow",
    });
    await inspect();
    result = JSON.parse(text);
    expect(result.events.capped).toBe(true);
    expect(result.events.rows).toHaveLength(1000);
    expect(text).not.toContain("overflow");
    expect(pages).toHaveBeenCalledWith("events", { limit: 1000 });
    expect(pages).toHaveBeenCalledWith("events", { after: 1000, limit: 1 });
    pages.mockRestore();
  } finally {
    state.close();
  }
});

test("corrupt legacy reference is isolated from valid later chunk metadata", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "legacy", repo: "owner/repo", mode: "branch" });
    const events = spyOn(state, "listOutputEvents").mockReturnValue([
      {
        sequence: 1,
        event: {
          type: "run.started",
          run_id: "legacy",
          ts: "2026-10-23T00:00:00.000Z",
          mode: "branch",
          repo: "owner/repo",
          profile: "standard",
          reason: "manual",
          plan: { chunks: 2, reviewers: [], samples: {}, review_runs: 0 },
          rerun: {
            chunks: [
              { version: 2, chunk: null },
              { version: 2, chunk: { id: "good", files: ["good.ts"] } },
            ],
          },
        },
      } as unknown as ReturnType<StateDb["listOutputEvents"]>[number],
    ]);
    let text = "";
    expect(
      (
        await runRunsInspectCommand({
          state,
          runId: "legacy",
          stdout: (value) => {
            text = value;
          },
        })
      ).exitCode,
    ).toBe(0);
    expect(JSON.parse(text).chunks).toEqual([
      { unavailable: "input-corrupt" },
      { chunk_id: "good", files: ["good.ts"] },
    ]);
    events.mockRestore();
  } finally {
    state.close();
  }
});
