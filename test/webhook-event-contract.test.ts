import { expect, test } from "bun:test";
import { JsonEventSink } from "../src/output/protocol.ts";
import { StateDb } from "../src/state/db.ts";
import { createWebhookHandler } from "../src/webhook/server.ts";

test("webhook diagnostics are not stream-json review events; existing ordering and terminal semantics remain", async () => {
  const lines: string[] = [];
  const sink = new JsonEventSink({
    runId: "run",
    now: () => "2026-10-29T00:00:00Z",
    write: (line) => lines.push(line),
  });
  expect(() => sink.emit({ type: "stage.started", stage: "review" })).toThrow("before run.started");
  sink.emit({
    type: "run.started",
    mode: "pr",
    repo: "owner/repo",
    profile: "standard",
    reason: "explicit",
    plan: {
      chunks: 1,
      reviewers: ["correctness"],
      samples: { correctness: 1, guidelines: 1, security: 1 },
      review_runs: 1,
    },
  });
  sink.emit({ type: "stage.started", stage: "review" });
  sink.emit({ type: "stage.completed", stage: "review", duration_ms: 1, counts: { findings: 0 } });
  const state = await StateDb.open(":memory:");
  const diagnostics: string[] = [];
  try {
    const handler = createWebhookHandler({
      state,
      secret: "secret",
      repositories: [],
      log: (line) => diagnostics.push(line),
    });
    expect(
      (
        await handler.fetch(
          new Request("http://localhost/github/webhooks", {
            method: "POST",
            body: "{}",
            headers: { "content-type": "application/json" },
          }),
        )
      ).status,
    ).toBe(401);
    expect(lines.length).toBe(3);
    expect(diagnostics).toEqual(["webhook authentication failed"]);
    const events = lines.map((line) => JSON.parse(line));
    expect(events.map((e) => e.type)).toEqual(["run.started", "stage.started", "stage.completed"]);
    expect(events.every((e) => e.run_id === "run" && typeof e.ts === "string")).toBe(true);
    expect(events[1].duration_ms).toBeUndefined();
    expect(events[2].duration_ms).toBe(1);
    expect(() =>
      sink.emit({
        type: "run.started",
        mode: "pr",
        repo: "owner/repo",
        profile: "standard",
        reason: "explicit",
        plan: {
          chunks: 1,
          reviewers: ["correctness"],
          samples: { correctness: 1, guidelines: 1, security: 1 },
          review_runs: 1,
        },
      }),
    ).toThrow("duplicate");
  } finally {
    state.close();
  }
});
