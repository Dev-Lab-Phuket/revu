import { expect, test } from "bun:test";
import { runRunsCommand } from "../src/cli/runs.ts";
import { runRunsInspectCommand } from "../src/cli/runs-inspect.ts";
import { toOutputStats, validateOutputEvent } from "../src/output/protocol.ts";
import { renderCacheDiagnostic } from "../src/output/summary.ts";
import { StateDb } from "../src/state/db.ts";
import { CACHE_FAILURE_PHASES, type CacheSummary, isCacheFailure } from "../src/types.ts";

test("bounded failure metadata survives state, list, inspect and summary while legacy JSON stays readable", async () => {
  const state = await StateDb.open(":memory:");
  try {
    for (const phase of CACHE_FAILURE_PHASES) {
      const cache: CacheSummary = {
        status: "off",
        reason: "backend failure",
        reused: 0,
        total: 1,
        failure: { phase, cause: "unknown" },
      };
      state.startRun({
        id: phase,
        repo: "owner/repo",
        mode: "branch",
        cache,
        tasks_reused: 0,
        tasks_total: 1,
      });
      expect(state.getRun(phase)?.cache).toEqual(cache);
      expect(state.listRuns().find((run) => run.id === phase)?.cache).toEqual(cache);
      let output = "";
      await runRunsInspectCommand({
        state,
        runId: phase,
        stdout: (text) => {
          output = text;
        },
      });
      expect(JSON.parse(output).run.cache).toEqual(cache);
      expect(renderCacheDiagnostic(cache, 0, 1)).toContain(`failure ${phase}/unknown`);
      const event = {
        type: "run.completed" as const,
        ts: new Date().toISOString(),
        run_id: phase,
        exit_code: 0,
        stats: toOutputStats({ findings_n: 0, chunks_reused: 0, cache }),
      };
      expect(() => validateOutputEvent(event)).not.toThrow();
      expect(event.stats.cache?.failure).toEqual(cache.failure);
    }
    let output = "";
    await runRunsCommand({
      state,
      stdout: (text) => {
        output += text;
      },
      stderr: () => {},
    });
    expect(output).toContain("failure lookup/unknown");
    const legacy: CacheSummary = { status: "write_skipped", reason: "legacy", reused: 0, total: 1 };
    state.startRun({ id: "legacy", repo: "owner/repo", mode: "branch", cache: legacy });
    expect(state.getRun("legacy")?.cache).toEqual(legacy);
    for (const failure of [
      null,
      { phase: "secret", cause: "unknown" },
      { phase: "lookup", cause: "SQL secret" },
      { phase: "lookup", cause: "busy", message: "secret" },
      [],
    ]) {
      expect(isCacheFailure(failure)).toBe(false);
      expect(() =>
        validateOutputEvent({
          type: "run.completed",
          ts: new Date().toISOString(),
          run_id: "invalid",
          exit_code: 0,
          stats: { findings_n: 0, chunks_reused: 0, cache: { ...legacy, failure } as CacheSummary },
        }),
      ).toThrow("invalid cache");
      expect(() =>
        state.startRun({
          id: "invalid",
          repo: "owner/repo",
          mode: "branch",
          cache: { ...legacy, failure } as CacheSummary,
        }),
      ).toThrow("invalid cache summary");
    }
  } finally {
    state.close();
  }
});
