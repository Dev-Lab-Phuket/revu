import { describe, expect, test } from "bun:test";
import type { AskPrOptions, AskResult } from "../src/ask/service.ts";
import { type TuiAskOptions, createTuiAskCallbacks } from "../src/cli/tui-ask.ts";
import type { Config } from "../src/config.ts";

const finding = {
  id: "finding-1",
  source: "correctness",
  kind: "bug",
  severity: "high",
  file: "src/example.ts",
  line: 12,
  title: "title",
  body: "body",
  confidence: 1,
  verdict: "real",
};

const result = (status: AskResult["status"]): AskResult => ({
  status,
  exitCode: status === "completed" ? 0 : status === "refused" ? 2 : status === "aborted" ? 130 : 1,
  runId: "ask-run",
  repo: "owner/repo",
  pr: 12,
  model: "openai/test",
  base_sha: "base",
  head_sha: "head",
  message: "message",
  answer: "answer",
  citations: [{ path: "src/example.ts", line: 12, end_line: 13, quote: "text" }],
  dropped_citations: 2,
  uncited: false,
  answer_truncated: true,
  limitations: ["limited"],
  usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
  cost_usd: 0.12,
  cost_complete: false,
});

function state(pr = 12, included = true, run = true): TuiAskOptions["state"] {
  return {
    listOutputEvents: () =>
      included ? [{ event: { type: "finding.added", run_id: "review-run", finding } }] : [],
    getRun: () => (run ? { id: "review-run", pr, repo: "owner/repo" } : null),
  } as unknown as TuiAskOptions["state"];
}

function callbacks(options: Partial<TuiAskOptions> = {}) {
  return createTuiAskCallbacks({ state: state(), config: {} as Config, ...options });
}

describe("TUI ask adapter", () => {
  test("maps one PR finding once with bounded context and its original signal", async () => {
    const controller = new AbortController();
    const calls: AskPrOptions[] = [];
    const ask = async (input: Parameters<NonNullable<TuiAskOptions["ask"]>>[0]) => {
      calls.push(input);
      return result("completed");
    };
    const large = { ...finding, title: "😀".repeat(2_000), body: "😀".repeat(2_000) };
    const selectedState = {
      listOutputEvents: () => [{ event: { type: "finding.added", run_id: "review-run", finding: large } }],
      getRun: () => ({ id: "review-run", pr: 12, repo: "owner/repo" }),
    } as unknown as TuiAskOptions["state"];

    const receipt = await callbacks({ state: selectedState, ask }).ask({
      runId: "review-run",
      id: finding.id,
      question: "why?",
      signal: controller.signal,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal).toBe(controller.signal);
    expect(calls[0]?.finding).toMatchObject({ id: finding.id, file: finding.file, line: finding.line });
    expect([...JSON.stringify(calls[0]?.finding)].length).toBeLessThanOrEqual(2_000);
    expect(receipt.status).toBe("completed");
  });

  test("resolves the selected run checkout before asking", async () => {
    const calls: AskPrOptions[] = [];
    const selectedState = {
      listOutputEvents: () => [
        { sequence: 1, event: { type: "finding.added", run_id: "review-run", finding } },
      ],
      getRun: () => ({ id: "review-run", pr: 12, repo: "owner/other" }),
    } as unknown as TuiAskOptions["state"];

    await callbacks({
      state: selectedState,
      repoFor: (repo) => {
        expect(repo).toBe("owner/other");
        return "/checked-out-other";
      },
      ask: async (input) => {
        calls.push(input);
        return result("completed");
      },
    }).ask({ runId: "review-run", id: finding.id, question: "why?", signal: new AbortController().signal });

    expect(calls[0]?.repo).toBe("/checked-out-other");
    expect(calls[0]?.repo).not.toBe(process.cwd());
  });

  test("fails missing selected-repository checkout before asking", async () => {
    let calls = 0;
    const receipt = await callbacks({
      repoFor: () => {
        throw new Error("repository unavailable: no configured checkout for owner/repo");
      },
      ask: async () => {
        calls++;
        return result("completed");
      },
    }).ask({ runId: "review-run", id: finding.id, question: "why?", signal: new AbortController().signal });

    expect(receipt).toMatchObject({
      status: "failed",
      message: "repository unavailable: no configured checkout for owner/repo",
    });
    expect(calls).toBe(0);
  });

  test("paginates stored events to find fingerprint matches", async () => {
    const pageCalls: { after?: number; limit?: number }[] = [];
    const target = { ...finding, fingerprint: "fingerprint-1001" };
    const events = [
      ...Array.from({ length: 1_000 }, (_, index) => ({
        sequence: index + 1,
        event: { type: "run.started", run_id: "review-run" },
      })),
      { sequence: 1_001, event: { type: "finding.added", run_id: "review-run", finding: target } },
    ];
    const selectedState = {
      listOutputEvents: (_runId: string, input?: { after?: number; limit?: number }) => {
        pageCalls.push(input ?? {});
        return events.filter((item) => item.sequence > (input?.after ?? 0)).slice(0, input?.limit);
      },
      getRun: () => ({ id: "review-run", pr: 12, repo: "owner/repo" }),
    } as unknown as TuiAskOptions["state"];
    let calls = 0;

    await callbacks({
      state: selectedState,
      ask: async () => {
        calls++;
        return result("completed");
      },
    }).ask({
      runId: "review-run",
      id: target.fingerprint,
      question: "why?",
      signal: new AbortController().signal,
    });

    expect(calls).toBe(1);
    expect(pageCalls).toEqual([
      { after: 0, limit: 1_000 },
      { after: 1_000, limit: 1_000 },
    ]);
  });

  test("refuses local findings without calling ask", async () => {
    let calls = 0;
    const receipt = await callbacks({
      state: state(0),
      ask: async () => {
        calls++;
        return result("completed");
      },
    }).ask({ runId: "review-run", id: finding.id, question: "why?", signal: new AbortController().signal });

    expect(receipt.status).toBe("refused");
    expect(receipt.message).toBe("ask needs a PR");
    expect(calls).toBe(0);
  });

  test("fails missing and stale findings without calling ask", async () => {
    for (const selectedState of [state(12, false), state(12, true, false)]) {
      let calls = 0;
      const receipt = await callbacks({
        state: selectedState,
        ask: async () => {
          calls++;
          return result("completed");
        },
      }).ask({ runId: "review-run", id: finding.id, question: "why?", signal: new AbortController().signal });
      expect(receipt).toMatchObject({ status: "failed", message: "finding not found for run" });
      expect(calls).toBe(0);
    }
  });

  test("maps every service status and metadata without persistence", async () => {
    for (const status of ["completed", "refused", "aborted", "failed"] as const) {
      const serviceResult = result(status);
      const receipt = await callbacks({ ask: async () => serviceResult }).ask({
        runId: "review-run",
        id: finding.id,
        question: "why?",
        signal: new AbortController().signal,
      });
      const { exitCode, pr, repo, ...expected } = serviceResult;
      void exitCode;
      void pr;
      void repo;
      expect(receipt).toEqual(expected);
    }
  });

  test("keeps actions free of service, runner, and VCS imports", async () => {
    const source = await Bun.file(new URL("../src/tui/actions.ts", import.meta.url)).text();
    expect(source).not.toMatch(/from .*(ask\/service|runner|vcs)\.ts/);
  });
});
