import { describe, expect, mock, test } from "bun:test";
import * as askService from "../src/ask/service.ts";
import { type AskResult, parseAskResponse } from "../src/ask/service.ts";
import { askJson, runAskCommand, writeAsk } from "../src/cli/ask.ts";
import { MAX_OUTPUT_EVENT_BYTES, validateOutputEvent } from "../src/output/protocol.ts";

function result(status: AskResult["status"] = "completed"): AskResult {
  return {
    status,
    exitCode: status === "completed" ? 0 : status === "refused" ? 2 : status === "aborted" ? 130 : 1,
    runId: "ask-run",
    repo: "owner/repo",
    pr: 7,
    model: "openai/test",
    base_sha: "base",
    head_sha: "head",
    ...(status === "completed" ? {} : { message: "bounded failure" }),
    answer: status === "completed" ? "Answer" : "",
    citations: [{ path: "src/a.ts", line: 2, end_line: 3, quote: "source" }],
    dropped_citations: 1,
    uncited: false,
    answer_truncated: false,
    limitations: ["comparison truncated"],
    usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
    cost_usd: 0.25,
    cost_complete: true,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>((done) => {
      resolve = done;
    }),
    resolve,
  };
}

function mockAsk(run: (input: { signal?: AbortSignal }) => Promise<AskResult>) {
  mock.module("../src/ask/service.ts", () => ({ ...askService, askPr: run }));
}

describe("ask CLI output", () => {
  test("serializes ask-specific JSON metadata", () => {
    const output = askJson(result());
    expect(output).toMatchObject({ run_id: "ask-run", exit_code: 0, head_sha: "head", dropped_citations: 1 });
    expect(output).not.toHaveProperty("exitCode");
  });

  test("refuses invalid PRs before ask work with bounded output in every format", async () => {
    for (const outputFormat of ["text", "json", "stream-json"] as const) {
      const lines: string[] = [];
      const exitCode = await runAskCommand({
        number: 1.5,
        question: "question",
        config: {} as never,
        outputFormat,
        stdout: (line) => lines.push(line),
      });

      expect(exitCode).toBe(2);
      expect(lines).toHaveLength(1);
      expect(Buffer.byteLength(lines[0] ?? "")).toBeLessThanOrEqual(MAX_OUTPUT_EVENT_BYTES);
      if (outputFormat === "text") {
        expect(lines[0]).toContain("Ask refused: ask needs a PR");
      } else {
        const output = JSON.parse(lines[0] ?? "{}");
        expect(output).toMatchObject({ status: "refused", exit_code: 2 });
        expect(output).not.toHaveProperty("pr");
        if (outputFormat === "stream-json") expect(() => validateOutputEvent(output)).not.toThrow();
      }
    }
  });

  test("renders concise text with citations, limits, usage, and cost", () => {
    const lines: string[] = [];
    writeAsk(result(), "text", (line) => lines.push(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Answer");
    expect(lines[0]).toContain("src/a.ts:2-3 — source");
    expect(lines[0]).toContain("Head: head");
    expect(lines[0]).toContain("Limitations: comparison truncated");
    expect(lines[0]).toContain("Cost: $0.250000 (complete)");
  });

  test("does not emit controls from parsed terminal text", () => {
    const parsed = parseAskResponse(JSON.stringify({ answer: "Answer\x1b[2J\x07" }));
    const lines: string[] = [];
    writeAsk({ ...result(), answer: parsed?.answer ?? "" }, "text", (line) => lines.push(line));
    expect(lines[0]).not.toContain("\x1b");
    expect(lines[0]).not.toContain("\x07");
  });

  test("rejects manually constructed ask events with unsafe controls", () => {
    const lines: string[] = [];
    writeAsk(result(), "stream-json", (line) => lines.push(line));
    const event = JSON.parse(lines[0] ?? "{}");
    for (const invalid of [
      { ...event, answer: "answer\x1b" },
      { ...event, message: "message\x07" },
      { ...event, limitations: ["limit\x9b"] },
      { ...event, citations: [{ ...event.citations[0], path: "src\na.ts" }] },
      { ...event, citations: [{ ...event.citations[0], quote: "quote\x1b" }] },
    ])
      expect(() => validateOutputEvent(invalid)).toThrow();
  });

  test("writes JSON to stdout only", () => {
    const lines: string[] = [];
    writeAsk(result(), "json", (line) => lines.push(line));
    expect(lines).toEqual([JSON.stringify(askJson(result()))]);
  });

  test("writes one validated, byte-bounded ask terminal event", () => {
    const lines: string[] = [];
    writeAsk(result(), "stream-json", (line) => lines.push(line));
    expect(lines).toHaveLength(1);
    expect(Buffer.byteLength(lines[0] ?? "")).toBeLessThanOrEqual(MAX_OUTPUT_EVENT_BYTES);
    const event = JSON.parse(lines[0] ?? "{}");
    expect(event).toMatchObject({ type: "ask.completed", run_id: "ask-run", status: "completed" });
    expect(typeof event.ts).toBe("string");
    expect(() => validateOutputEvent(event)).not.toThrow();
  });

  test("renders every terminal status without stderr output", () => {
    for (const status of ["refused", "failed", "aborted"] as const) {
      const lines: string[] = [];
      writeAsk(result(status), "text", (line) => lines.push(line));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`Ask ${status}: bounded failure`);
    }
  });

  test("installs and disposes owned signal handlers around an in-flight ask", async () => {
    const pending = deferred<AskResult>();
    let seen: AbortSignal | undefined;
    mockAsk((input) => {
      seen = input.signal;
      return pending.promise;
    });
    const before = { SIGINT: process.listenerCount("SIGINT"), SIGTERM: process.listenerCount("SIGTERM") };
    const task = runAskCommand({
      number: 1,
      question: "question",
      config: {} as never,
      outputFormat: "text",
      stdout: () => undefined,
    });
    try {
      await Promise.resolve();
      expect(seen).toBeDefined();
      expect(process.listenerCount("SIGINT")).toBe(before.SIGINT + 1);
      expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM + 1);
    } finally {
      pending.resolve(result());
      await task;
    }
    expect(process.listenerCount("SIGINT")).toBe(before.SIGINT);
    expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM);
  });

  test("does not install owned signal handlers when a signal is injected", async () => {
    const pending = deferred<AskResult>();
    const controller = new AbortController();
    mockAsk(() => pending.promise);
    const before = { SIGINT: process.listenerCount("SIGINT"), SIGTERM: process.listenerCount("SIGTERM") };
    const task = runAskCommand({
      number: 1,
      question: "question",
      config: {} as never,
      outputFormat: "text",
      stdout: () => undefined,
      signal: controller.signal,
    });
    try {
      await Promise.resolve();
      expect(process.listenerCount("SIGINT")).toBe(before.SIGINT);
      expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM);
    } finally {
      pending.resolve(result());
      await task;
    }
    expect(process.listenerCount("SIGINT")).toBe(before.SIGINT);
    expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM);
  });

  test("passes a pre-aborted injected signal through as aborted output", async () => {
    let seen: AbortSignal | undefined;
    mockAsk((input) => {
      seen = input.signal;
      return Promise.resolve(result("aborted"));
    });
    const lines: string[] = [];
    const exitCode = await runAskCommand({
      number: 1,
      question: "question",
      config: {} as never,
      outputFormat: "stream-json",
      stdout: (line) => lines.push(line),
      signal: AbortSignal.abort(),
    });
    expect(seen?.aborted).toBe(true);
    expect(exitCode).toBe(130);
    expect(Buffer.byteLength(lines[0] ?? "")).toBeLessThanOrEqual(MAX_OUTPUT_EVENT_BYTES);
    expect(() => validateOutputEvent(JSON.parse(lines[0] ?? "{}"))).not.toThrow();
  });
});
