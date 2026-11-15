import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  type ChunkRerunManifest,
  buildRecordedRunInput,
  chunkRerunManifestV3,
  chunkReviewInput,
} from "../src/input/chunk.ts";
import {
  DOCUMENTATION_OUTPUT_MAX_BYTES,
  type DocumentationOutput,
  validateDocumentationOutput,
} from "../src/output/documentation.ts";
import {
  type FinalJsonOutput,
  JsonEventSink,
  parseOutputFormat,
  serializeFinalJson,
  toOutputStats,
  validateOutputEvent,
} from "../src/output/protocol.ts";
import type { Finding } from "../src/types.ts";

describe("output protocol", () => {
  test("provider transient failure output uses the closed public vocabulary", async () => {
    const failure = {
      stage: "review" as const,
      task_id: "a".repeat(64),
      model: "m",
      transport_code: "provider_transient" as const,
    };
    const event = {
      type: "run.failed" as const,
      ts: new Date().toISOString(),
      run_id: "provider-transient",
      error: "review stopped",
      stats: { findings_n: 0, chunks_reused: 0 },
      failure,
    };
    expect(() => validateOutputEvent(event)).not.toThrow();
    const schema = JSON.parse(
      await readFile(new URL("../docs/output-protocol.schema.json", import.meta.url), "utf8"),
    );
    expect(validOutputSchema(failure, schema.definitions.gate_failure, schema)).toBe(true);
    for (const transport_code of ["server_error", "unknown", "provider_transient SECRET"]) {
      const invalid = { ...failure, transport_code };
      expect(() =>
        validateOutputEvent({ ...event, failure: invalid } as unknown as Parameters<
          typeof validateOutputEvent
        >[0]),
      ).toThrow("invalid gate failure");
      expect(validOutputSchema(invalid, schema.definitions.gate_failure, schema)).toBe(false);
    }
    expect(() =>
      validateOutputEvent({ ...event, failure: { ...failure, message: "SECRET" } } as unknown as Parameters<
        typeof validateOutputEvent
      >[0]),
    ).toThrow("invalid gate failure");
  });
  test("duplicate-check statistics survive projection and reject unsafe counts", () => {
    const duplicate_check = {
      enabled: true,
      status: "incomplete" as const,
      candidate_pairs: 21,
      reasons: ["candidate evidence or pair limit omitted work"],
      selected_pairs: 20,
      omitted_pairs: 1,
      requests: 4,
      same: 2,
      different: 3,
      unsure: 15,
      merged: 1,
    };
    const stats = toOutputStats({ findings_n: 3, chunks_reused: 1, duplicate_check });
    expect(stats.duplicate_check).toEqual(duplicate_check);
    const event = {
      type: "run.completed" as const,
      ts: new Date().toISOString(),
      run_id: "duplicate",
      stats,
      exit_code: 2,
    };
    expect(() => validateOutputEvent(event)).not.toThrow();
    expect(() =>
      validateOutputEvent({
        ...event,
        stats: { ...stats, duplicate_check: { ...duplicate_check, requests: 5 } },
      }),
    ).toThrow("invalid duplicate check");
    for (const invalid of [
      { candidate_pairs: -1 },
      { reasons: Array(5).fill("reason") },
      { reasons: ["x".repeat(201)] },
    ])
      expect(() =>
        validateOutputEvent({
          ...event,
          stats: { ...stats, duplicate_check: { ...duplicate_check, ...invalid } },
        }),
      ).toThrow("invalid duplicate check");
  });
  test("final JSON validates optional nothing-reviewed fields", () => {
    const output: FinalJsonOutput = {
      run: { id: "empty", mode: "pr", repo: "owner/repo", pr: 1 },
      profile: { name: "standard", reason: "test" },
      plan: {
        chunks: 0,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
      findings: [],
      skipped: {},
      stats: { findings_n: 0, chunks_reused: 0 },
      exit_code: 0,
    };
    const legacy = JSON.parse(serializeFinalJson(output));
    expect(legacy).toEqual(output);
    expect(legacy).not.toHaveProperty("reviewed_files");
    expect(legacy).not.toHaveProperty("nothing_reviewed");
    for (const fields of [
      { reviewed_files: 0, nothing_reviewed: true },
      { reviewed_files: 27, nothing_reviewed: false },
      { reviewed_files: 0 },
      { nothing_reviewed: false },
    ])
      expect(JSON.parse(serializeFinalJson({ ...output, ...fields }))).toEqual({ ...output, ...fields });
    for (const reviewed_files of [
      -1,
      0.5,
      Number.MAX_SAFE_INTEGER + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "0",
      null,
    ])
      expect(() => serializeFinalJson({ ...output, reviewed_files } as unknown as FinalJsonOutput)).toThrow(
        "invalid reviewed_files",
      );
    for (const nothing_reviewed of ["yes", 0, null])
      expect(() => serializeFinalJson({ ...output, nothing_reviewed } as unknown as FinalJsonOutput)).toThrow(
        "invalid nothing_reviewed",
      );
  });

  test("nothing-reviewed completion fields are validated", async () => {
    const event = {
      type: "run.completed" as const,
      ts: new Date().toISOString(),
      run_id: "empty",
      stats: { findings_n: 0, chunks_reused: 0 },
      exit_code: 0,
      reviewed_files: 0,
      nothing_reviewed: true,
    };
    expect(() => validateOutputEvent(event)).not.toThrow();
    const schema = JSON.parse(
      await readFile(new URL("../docs/output-protocol.schema.json", import.meta.url), "utf8"),
    );
    expect(validOutputSchema(event, schema.oneOf[1], schema)).toBe(true);
    for (const invalid of [{ reviewed_files: -1 }, { reviewed_files: 0.5 }, { nothing_reviewed: "yes" }])
      expect(() =>
        validateOutputEvent({ ...event, ...invalid } as unknown as Parameters<typeof validateOutputEvent>[0]),
      ).toThrow();
  });
  test("effective effort and variant disposition validate in events and instances", async () => {
    const event = {
      type: "task.completed" as const,
      run_id: "r",
      ts: new Date().toISOString(),
      reviewer: "correctness" as const,
      chunk: 1,
      sample: 1,
      duration_ms: 0,
      findings_n: 0,
      completed: 1,
      total: 1,
      remaining_est_ms: 0,
      effective_effort: "medium" as const,
      variant_ignored: false,
      variant_downgraded: true,
    };
    const provenance = {
      attempts: [
        {
          ordinal: 1,
          purpose: "initial" as const,
          outcome: "success" as const,
          usage_complete: true,
          effective_effort: "medium" as const,
          variant_downgraded: true,
        },
      ],
    };
    const attempt = provenance.attempts[0];
    if (!attempt) throw new Error("missing attempt");
    expect(() => validateOutputEvent({ ...event, provenance })).not.toThrow();
    expect(() =>
      validateOutputEvent({
        ...event,
        provenance: { attempts: [{ ...attempt, effective_effort: "invalid" as never }] },
      }),
    ).toThrow();
    expect(() =>
      validateOutputEvent({
        ...event,
        provenance: { attempts: [{ ...attempt, variant_downgraded: "yes" as never }] },
      }),
    ).toThrow();
    expect(() => validateOutputEvent(event)).not.toThrow();
    expect(() => validateOutputEvent({ ...event, effective_effort: "invalid" as never })).toThrow();
    expect(() => validateOutputEvent({ ...event, variant_ignored: "true" as never })).toThrow();
    const schema = JSON.parse(
      await readFile(new URL("../docs/output-protocol.schema.json", import.meta.url), "utf8"),
    );
    const serialized = JSON.stringify(schema);
    expect(serialized).toContain('"effective_effort":{"enum":["low","medium","high"]}');
    expect(serialized).toContain('"variant_downgraded":{"type":"boolean"}');
  });
  test("verify failures correlate only with verifier task completions", () => {
    const failure = {
      stage: "verify" as const,
      task_id: "a".repeat(64),
      model: "m",
      fatal_code: "exhausted" as const,
    };
    const task = {
      type: "task.completed" as const,
      run_id: "verify",
      ts: new Date().toISOString(),
      reviewer: "verifier" as const,
      chunk: 1,
      sample: 1,
      duration_ms: 0,
      findings_n: 0,
      completed: 1,
      total: 1,
      remaining_est_ms: 0,
      failed: true,
      task_id: failure.task_id,
      model: "m",
      failure,
    };
    expect(() => validateOutputEvent(task)).not.toThrow();
    expect(() =>
      validateOutputEvent({
        type: "run.failed",
        run_id: "verify",
        ts: task.ts,
        error: "verifier stopped",
        stats: { findings_n: 0, chunks_reused: 0 },
        failure,
      }),
    ).not.toThrow();
    expect(() => validateOutputEvent({ ...task, reviewer: "correctness" })).toThrow(
      "inconsistent gate failure",
    );
    expect(() => validateOutputEvent({ ...task, failed: false })).toThrow("inconsistent gate failure");
    for (const invalid of [
      { stage: "verifier" },
      { message: "SECRET" },
      { task_id: `verify:${failure.task_id}` },
    ])
      expect(() =>
        validateOutputEvent({ ...task, failure: { ...failure, ...invalid } } as Parameters<
          typeof validateOutputEvent
        >[0]),
      ).toThrow("invalid gate failure");
  });
  test("stage-route schema and runtime retain billing without accepting credential fields", async () => {
    const schema = JSON.parse(
      await readFile(new URL("../docs/output-protocol.schema.json", import.meta.url), "utf8"),
    );
    const attempt = {
      stage: "verifier",
      model: "openai/gpt@owner+fast",
      billing: "subscription" as const,
      endpoint: "codex",
      usage_complete: true,
      usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
    };
    const stats = { findings_n: 0, chunks_reused: 0, stage_attempts: [attempt] };
    expect(validOutputSchema(stats, schema.definitions.stats, schema)).toBe(true);
    expect(toOutputStats(stats)).toHaveProperty("stage_attempts", [attempt]);
    const event = {
      type: "task.completed" as const,
      run_id: "stage",
      ts: new Date().toISOString(),
      reviewer: "verifier" as const,
      chunk: 1,
      sample: 1,
      duration_ms: 0,
      findings_n: 0,
      completed: 1,
      total: 1,
      remaining_est_ms: 0,
      cost_usd: 1,
      cost_complete: true,
      cost_components: { subscription: { cost_usd: 1, cost_complete: true } },
      stage_attempts: [attempt],
    };
    expect(validOutputSchema(event, schema.oneOf[1], schema)).toBe(true);
    expect(() => validateOutputEvent(event)).not.toThrow();
    for (const extra of [
      { accountId: "fake-secret" },
      { auth_file: "/fake/auth.json" },
      { native_history: [] },
      { endpoint: "/fake/auth" },
      { model: "bad\nmodel" },
    ]) {
      const stage_attempts = [{ ...attempt, ...extra }];
      expect(validOutputSchema({ ...stats, stage_attempts }, schema.definitions.stats, schema)).toBe(false);
      expect(() => validateOutputEvent({ ...event, stage_attempts })).toThrow("invalid stage costs");
      expect(() =>
        validateOutputEvent({
          type: "run.completed",
          run_id: "stage",
          ts: event.ts,
          stats: { ...stats, stage_attempts },
          exit_code: 0,
        }),
      ).toThrow("invalid stage costs");
    }
    expect(() =>
      validateOutputEvent({
        ...event,
        cost_components: { subscription: { cost_usd: -1, cost_complete: true } },
      }),
    ).toThrow("invalid cost components");
  });
  test("published terminal schema admits mixed notional components but no credential metadata", async () => {
    const schema = JSON.parse(
      await readFile(new URL("../docs/output-protocol.schema.json", import.meta.url), "utf8"),
    );
    const stats = {
      findings_n: 0,
      cost_usd: 1.5,
      cost_complete: false,
      cost_components: {
        subscription: { cost_usd: 1, cost_complete: true },
        api: { cost_usd: 0.5, cost_complete: false },
      },
    };
    expect(validOutputSchema(stats, schema.definitions.stats, schema)).toBe(true);
    for (const cost_components of [
      { subscription: { cost_usd: -1, cost_complete: true } },
      { api: { cost_usd: 1, cost_complete: 1 } },
      { subscription: { cost_usd: 1, cost_complete: true, accountId: "fake" } },
      { auth_file: "/fake/credential/path" },
    ])
      expect(validOutputSchema({ ...stats, cost_components }, schema.definitions.stats, schema)).toBe(false);
  });
  test("published provenance schema retains safe route billing additively", async () => {
    const schema = JSON.parse(
      await readFile(new URL("../docs/output-protocol.schema.json", import.meta.url), "utf8"),
    );
    const attempt = {
      ordinal: 1,
      purpose: "initial",
      outcome: "success",
      usage_complete: true,
      billing: "api",
      fallback_from: "sub",
    };
    expect(validOutputSchema(attempt, schema.definitions.provenance_attempt, schema)).toBe(true);
    for (const extra of [
      { billing: "mixed" },
      { fallback_from: "/auth/path" },
      { accountId: "secret" },
      { native_history: [] },
    ])
      expect(validOutputSchema({ ...attempt, ...extra }, schema.definitions.provenance_attempt, schema)).toBe(
        false,
      );
  });
  test("terminal protocol retains and validates route billing", () => {
    const instance = {
      reviewer: "correctness" as const,
      chunk: 1,
      sample: 1,
      tokens_est: 0,
      billing: "api" as const,
      fallback_from: "sub",
    };
    const output: FinalJsonOutput = {
      run: { id: "billing", mode: "branch", repo: "r" },
      profile: { name: "standard", reason: "default" },
      plan: {
        chunks: 1,
        reviewers: ["correctness"],
        samples: { correctness: 1, guidelines: 0, security: 0 },
        review_runs: 1,
      },
      skipped: {},
      exit_code: 2,
      findings: [],
      stats: { findings_n: 0, chunks_reused: 0, instances: [instance] },
      status: "partial",
    };
    expect(JSON.parse(serializeFinalJson(output)).stats.instances).toEqual([instance]);
    for (const fields of [{ billing: "mixed" }, { fallback_from: "/auth/file" }])
      expect(() =>
        serializeFinalJson({
          ...output,
          stats: { ...output.stats, instances: [{ ...instance, ...fields } as never] },
        }),
      ).toThrow("invalid billing metadata");
  });

  test("projects unsure downgrade counts into completion events including zero and absence", () => {
    for (const count of [2, 0, undefined]) {
      const stats = toOutputStats(count === undefined ? {} : { unsure_downgraded: count });
      expect(stats.unsure_downgraded).toBe(count);
      expect(Object.hasOwn(stats, "unsure_downgraded")).toBe(count !== undefined);
      const lines: string[] = [];
      const sink = new JsonEventSink({ runId: "r", write: (line) => lines.push(line) });
      sink.emit({
        type: "run.started",
        mode: "branch",
        repo: "owner/repo",
        profile: "standard",
        reason: "test",
        plan: {
          chunks: 0,
          reviewers: [],
          samples: { correctness: 0, guidelines: 0, security: 0 },
          review_runs: 0,
        },
      });
      sink.emit({ type: "run.completed", stats, exit_code: 0 });
      const event = JSON.parse(lines[1] ?? "{}");
      expect(event.type).toBe("run.completed");
      expect(event.stats.unsure_downgraded).toBe(count);
      expect(Object.hasOwn(event.stats, "unsure_downgraded")).toBe(count !== undefined);
    }
  });

  test("parses formats and maps --json alias", () => {
    expect(parseOutputFormat(undefined)).toBe("text");
    expect(parseOutputFormat("stream-json")).toBe("stream-json");
    expect(parseOutputFormat(undefined, true)).toBe("json");
    expect(() => parseOutputFormat("ndjson")).toThrow("invalid output format");
  });

  test("serializes final json without human text pollution and complete findings", () => {
    const out: FinalJsonOutput = {
      run: { id: "r1", mode: "pr", repo: "owner/repo", pr: 1, base_sha: "b", head_sha: "h" },
      profile: { name: "standard", reason: "selected by cli" },
      plan: {
        chunks: 1,
        reviewers: ["correctness"],
        samples: { correctness: 1, guidelines: 0, security: 0 },
        review_runs: 1,
      },
      findings: [finding()],
      skipped: { guidelines: 1 },
      stats: {
        tokens_est: 3,
        cached_input_tokens: 2,
        findings_n: 1,
        chunks_reused: 0,
        usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
        cost_usd: null,
        cost_complete: false,
        fix_checks: 1,
        unsure_downgraded: 2,
        invalid_verifier_locations: { line_beyond_eof: 1, end_line_beyond_eof: 2 },
        dropped_low: 2,
        inline_overflow: 3,
        unpriced_models: ["openai/x"],
        refusal: { planned: 44, max: 40, reason: "size" },
        models: { correctness: "openai/x" },
        static_checks: [{ tool: "osv", status: "ok", detail: "clear", findings_n: 0 }],
      },
      exit_code: 2,
    };
    const parsed = JSON.parse(serializeFinalJson(out));
    expect(parsed).toEqual(out);
    for (const value of [true, false])
      expect(() =>
        serializeFinalJson({
          ...out,
          stats: {
            ...out.stats,
            timed_out: 1,
            finalized_after_cap: 0,
            instances: [{ timed_out: value, finalized_after_cap: value }],
          } as never,
        }),
      ).not.toThrow();
    for (const stats of [{ timed_out: -1 }, { finalized_after_cap: 0.5 }, { timed_out: true }])
      expect(() => serializeFinalJson({ ...out, stats: { ...out.stats, ...stats } as never })).toThrow(
        "invalid cap stats",
      );
    for (const stats of [{ instances: [{ timed_out: 1 }] }, { instances: [{ finalized_after_cap: "true" }] }])
      expect(() => serializeFinalJson({ ...out, stats: { ...out.stats, ...stats } as never })).toThrow(
        "invalid cap stats",
      );
    for (const unsure_downgraded of [-1, 0.5, true, Number.MAX_SAFE_INTEGER + 1])
      expect(() =>
        serializeFinalJson({ ...out, stats: { ...out.stats, unsure_downgraded } as never }),
      ).toThrow("invalid unsure downgraded count");
    for (const invalid_verifier_locations of [
      { line_beyond_eof: -1, end_line_beyond_eof: 0 },
      { line_beyond_eof: 0, end_line_beyond_eof: 0.5 },
    ])
      expect(() =>
        serializeFinalJson({ ...out, stats: { ...out.stats, invalid_verifier_locations } as never }),
      ).toThrow("invalid verifier locations");
    const { static_checks: _staticChecks, ...legacyStats } = out.stats;
    expect(() => serializeFinalJson({ ...out, stats: legacyStats })).not.toThrow();
    for (const static_checks of [
      [{ tool: "x", status: "unknown", findings_n: 0 }],
      [{ tool: "x", status: "ok", findings_n: -1 }],
      [{ tool: "", status: "ok", findings_n: 0 }],
      [{ tool: "x", status: "ok", detail: "x".repeat(501), findings_n: 0 }],
      Array.from({ length: 101 }, () => ({ tool: "x", status: "ok", findings_n: 0 })),
      Array.from({ length: 100 }, () => ({
        tool: "x".repeat(100),
        status: "ok",
        detail: "é".repeat(500),
        findings_n: 0,
      })),
    ])
      expect(() => serializeFinalJson({ ...out, stats: { ...out.stats, static_checks } as never })).toThrow(
        "invalid static checks",
      );
    expect(parsed.findings[0]).toMatchObject({
      fingerprint: "f".repeat(40),
      verdict: "real",
      seen_in: { count: 1, total: 2 },
    });
    expect(JSON.stringify(parsed)).not.toContain("Refusing ");
    expect(parsed.stats.models.correctness).toBe("openai/x");
  });

  test("projects persistence-only stats out of public events", () => {
    const persisted = {
      chunks_reused: 1,
      findings_n: 2,
      tokens_input: 3,
      invalid_verifier_locations: { line_beyond_eof: 1, end_line_beyond_eof: 2 },
      profile: "standard",
      chunks: 4,
      samples: 5,
      instances: [],
      static_checks: [{ tool: "osv", status: "ok" as const, detail: "clear", findings_n: 0 }],
      skipped: {},
    };
    const stats = toOutputStats(persisted);
    const check = persisted.static_checks.at(0);
    if (!check) throw new Error("missing static check");
    check.detail = "changed";
    expect(stats).toEqual({
      chunks_reused: 1,
      findings_n: 2,
      tokens_input: 3,
      invalid_verifier_locations: { line_beyond_eof: 1, end_line_beyond_eof: 2 },
      instances: [],
      static_checks: [{ tool: "osv", status: "ok", detail: "clear", findings_n: 0 }],
    });
  });

  test("projects and validates optional approval stats", () => {
    const approval = {
      mode: "shadow",
      decision: "would_approve",
      reason: "no_blocking_findings",
      blocking: 0,
    } as const;
    const stats = toOutputStats({ chunks_reused: 0, findings_n: 0, approval });
    expect(stats.approval).toBe(approval);
    expect(approval).toEqual({
      mode: "shadow",
      decision: "would_approve",
      reason: "no_blocking_findings",
      blocking: 0,
    });

    const event = {
      type: "run.completed",
      ts: "2026-01-01T00:00:00.000Z",
      run_id: "approval",
      stats,
      exit_code: 0,
    } as const;
    expect(() => validateOutputEvent(event)).not.toThrow();
    expect(JSON.parse(JSON.stringify(event)).stats.approval).toEqual(approval);

    const final: FinalJsonOutput = {
      run: { id: "approval", mode: "branch", repo: "owner/repo" },
      profile: { name: "standard", reason: "test" },
      plan: {
        chunks: 0,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
      findings: [],
      skipped: {},
      stats,
      exit_code: 0,
    };
    expect(JSON.parse(serializeFinalJson(final)).stats.approval).toEqual(approval);

    const absentEvent = { ...event, stats: toOutputStats({ chunks_reused: 0, findings_n: 0 }) };
    expect(JSON.parse(JSON.stringify(absentEvent)).stats).not.toHaveProperty("approval");
    expect(JSON.parse(serializeFinalJson({ ...final, stats: absentEvent.stats })).stats).not.toHaveProperty(
      "approval",
    );

    for (const valid of [
      approval,
      { mode: "shadow", decision: "not_eligible", reason: "blocking_findings", blocking: 1 },
      { mode: "shadow", decision: "not_eligible", reason: "run_partial", blocking: 0 },
      { mode: "shadow", decision: "not_eligible", reason: "run_refused", blocking: 0 },
      { mode: "shadow", decision: "not_eligible", reason: "run_aborted", blocking: 0 },
      { mode: "shadow", decision: "not_eligible", reason: "run_failed", blocking: 0 },
      { mode: "live", decision: "live_blocked", reason: "live_unsupported", blocking: 0 },
    ])
      expect(() =>
        validateOutputEvent({ ...event, stats: { ...event.stats, approval: valid } } as never),
      ).not.toThrow();

    for (const invalid of [
      { mode: "invalid", decision: "would_approve", reason: "no_blocking_findings", blocking: 0 },
      { mode: "shadow", decision: "invalid", reason: "no_blocking_findings", blocking: 0 },
      { mode: "shadow", decision: "would_approve", reason: "invalid", blocking: 0 },
      { mode: "shadow", decision: "would_approve", reason: "no_blocking_findings", blocking: -1 },
      { mode: "shadow", decision: "would_approve", reason: "no_blocking_findings", blocking: 1 },
      { mode: "shadow", decision: "not_eligible", reason: "no_blocking_findings", blocking: 0 },
      { mode: "live", decision: "not_eligible", reason: "blocking_findings", blocking: 1 },
      { mode: "shadow", decision: "live_blocked", reason: "live_unsupported", blocking: 0 },
      { mode: "live", decision: "live_blocked", reason: "blocking_findings", blocking: 0 },
      { mode: "shadow", decision: "not_eligible", reason: "blocking_findings", blocking: 0 },
    ])
      expect(() =>
        validateOutputEvent({ ...event, stats: { ...event.stats, approval: invalid } } as never),
      ).toThrow("invalid approval");
  });

  test("stream sink enforces start and terminal ordering with single-line json", () => {
    const lines: string[] = [];
    const sink = new JsonEventSink({
      runId: "r1",
      now: () => "2026-01-01T00:00:00.000Z",
      write: (line) => lines.push(line),
    });
    const plan = {
      chunks: 1,
      reviewers: [],
      samples: { correctness: 0, guidelines: 0, security: 0 },
      review_runs: 0,
    };
    expect(() => sink.emit({ type: "heartbeat" })).toThrow(/before run.started/);
    expect(
      sink.emit({
        type: "run.started",
        mode: "pr",
        repo: "owner/repo",
        profile: "standard",
        reason: "ok",
        plan,
        scope: "incremental",
        scope_reason: "tree diff, history rewritten",
      }),
    ).toBe(true);
    expect(() =>
      sink.emit({
        type: "run.started",
        mode: "pr",
        repo: "owner/repo",
        profile: "standard",
        reason: "dupe",
        plan,
      }),
    ).toThrow(/duplicate run.started/);
    expect(
      sink.emit({
        type: "task.completed",
        reviewer: "correctness",
        chunk: 1,
        sample: 1,
        duration_ms: 10,
        findings_n: 1,
        completed: 1,
        total: 1,
        tokens_est: 2,
        cached_input_tokens: 1,
        remaining_est_ms: 0,
        usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
        cost_usd: null,
      }),
    ).toBe(true);
    expect(sink.emit({ type: "finding.added", finding: finding() })).toBe(true);
    expect(
      sink.emit({
        type: "run.failed",
        status: "aborted",
        error: "SIGINT",
        stats: {
          tokens_est: 2,
          cached_input_tokens: 1,
          chunks_reused: 0,
          findings_n: 1,
          task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
        },
      }),
    ).toBe(true);
    expect(() =>
      sink.emit({
        type: "run.completed",
        stats: { tokens_est: 2, cached_input_tokens: 1, chunks_reused: 0, findings_n: 1 },
        exit_code: 1,
      }),
    ).toThrow(/after terminal/);
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(line).not.toContain("\n");
    expect(lines.map((line) => JSON.parse(line))).toMatchObject([
      {
        type: "run.started",
        scope: "incremental",
        scope_reason: "tree diff, history rewritten",
        ts: "2026-01-01T00:00:00.000Z",
        run_id: "r1",
      },
      { type: "task.completed", run_id: "r1" },
      { type: "finding.added", finding: { fingerprint: "f".repeat(40), verdict: "real" } },
      { type: "run.failed", status: "aborted", error: "SIGINT" },
    ]);
  });

  test("rejects legacy public abort events and malformed abort stats", () => {
    const sink = new JsonEventSink({ runId: "reject", write: () => undefined });
    sink.emit({
      type: "run.started",
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan: {
        chunks: 0,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    expect(() =>
      sink.emit({ type: "run.aborted", reason: "SIGINT", stats: { findings_n: 0 } } as never),
    ).toThrow("invalid output event type");
    expect(() =>
      sink.emit({
        type: "run.failed",
        status: "aborted",
        error: "SIGINT",
        stats: { findings_n: 0, chunks_reused: 0 },
      }),
    ).toThrow("aborted run requires task counts");
  });

  test("keeps compact v3 rerun events below the stream limit", () => {
    const snapshot = "x".repeat(300_000);
    const chunks = chunkReviewInput(
      {
        repo: "owner/repo",
        cwd: "/repo",
        mode: "branch",
        base_sha: "base",
        head_sha: "head",
        changed_files: ["a.ts", "b.ts"],
        hunks: [
          { file: "a.ts", text: "@@ -0,0 +1,1 @@\n+a", new_start: 1, new_lines: 1, added_lines: [1] },
          { file: "b.ts", text: "@@ -0,0 +1,1 @@\n+b", new_start: 1, new_lines: 1, added_lines: [1] },
        ],
        source_snapshot: {
          version: 1,
          patch: snapshot,
          entries: [{ path: "a.ts", deleted: false }],
          digest: "a".repeat(64),
        },
      },
      new Map(),
      { maxFiles: 1, maxDiffLines: 100 },
    );
    const recorded = buildRecordedRunInput(chunks);
    const lines: string[] = [];
    const sink = new JsonEventSink({ runId: "r2", write: (line) => lines.push(line) });
    sink.emit({
      type: "run.started",
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan: {
        chunks: 2,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
      rerun: {
        chunks: chunks.map((chunk) =>
          chunkRerunManifestV3(recorded, chunk.chunk.id),
        ) as unknown as ChunkRerunManifest[],
      },
    });
    const [line] = lines;
    if (!line) throw new Error("missing output event");
    expect(Buffer.byteLength(line)).toBeLessThan(262_144);
    expect(line).not.toContain(snapshot);
  });

  test("published schema is json with final and event branches", async () => {
    const schema = JSON.parse(await readFile("docs/output-protocol.schema.json", "utf8"));
    expect(schema.oneOf).toHaveLength(2);
    expect(schema.definitions.finding.required).toContain("verdict");
    expect(JSON.stringify(schema)).toContain("run.started");
    expect(JSON.stringify(schema)).toContain("run.completed");
    expect(JSON.stringify(schema)).not.toContain("run.aborted");
    expect(
      validOutputSchema(
        { type: "run.aborted", ts: "now", run_id: "legacy", reason: "SIGINT", stats: { findings_n: 0 } },
        schema,
        schema,
      ),
    ).toBe(false);
    expect(validOutputSchema("x", { oneOf: [{ const: "x" }, { const: "x" }] }, schema)).toBe(false);
    const finalStats = schema.definitions.stats.properties;
    const eventMode = schema.oneOf[1].properties.mode.enum;
    expect(finalStats.models.additionalProperties.type).toBe("string");
    expect(finalStats.cached_input_tokens.type).toBe("integer");
    expect(eventMode).toContain("changes");
    expect(finalStats.usage.$ref).toBe("#/definitions/usage");
    expect(finalStats.cost_usd.type).toEqual(["number", "null"]);
    expect(schema.oneOf[1].properties.usage.$ref).toBe("#/definitions/usage");
    expect(schema.oneOf[1].properties.cost_usd.type).toEqual(["number", "null"]);
    expect(finalStats.tokens_est.type).toBe("integer");
    expect(finalStats.fix_checks.type).toBe("integer");
    expect(finalStats.dropped_low.type).toBe("integer");
    expect(finalStats.inline_overflow.type).toBe("integer");
    expect(finalStats.unpriced_models.items.type).toBe("string");
    expect(finalStats.static_checks).toMatchObject({
      type: "array",
      maxItems: 100,
      items: {
        required: ["tool", "status", "findings_n"],
        properties: {
          tool: { type: "string", minLength: 1, maxLength: 100 },
          status: { enum: ["ok", "skipped", "pending", "failed"] },
          detail: { type: "string", maxLength: 500 },
          findings_n: { type: "integer", minimum: 0 },
        },
      },
    });
    expect(schema.oneOf[1].properties.completed.type).toBe("integer");
    expect(schema.oneOf[1].properties.total.type).toBe("integer");
    expect(finalStats.timed_out).toEqual({ type: "integer", minimum: 0 });
    expect(finalStats.finalized_after_cap).toEqual({ type: "integer", minimum: 0 });
    expect(finalStats.unsure_downgraded).toEqual({ type: "integer", minimum: 0, maximum: 9007199254740991 });
    expect(finalStats.invalid_verifier_locations).toEqual({
      type: "object",
      required: ["line_beyond_eof", "end_line_beyond_eof"],
      properties: {
        line_beyond_eof: { type: "integer", minimum: 0 },
        end_line_beyond_eof: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    });
    expect(schema.oneOf[1].properties.turns).toEqual({ type: "integer", minimum: 0 });
    expect(schema.oneOf[1].properties.max_turns).toEqual({ type: "integer", minimum: 1 });
    expect(schema.oneOf[1].properties.timed_out).toEqual({ type: "boolean" });
    expect(schema.oneOf[1].properties.finalized_after_cap).toEqual({ type: "boolean" });
    expect(finalStats.refusal.properties.reason.enum).toEqual(["cost", "size"]);
    expect(finalStats.instances.items.properties.timed_out).toEqual({ type: "boolean" });
    expect(finalStats.instances.items.properties.finalized_after_cap).toEqual({ type: "boolean" });
    expect(schema.definitions.rerun_manifest_v3.properties.version.const).toBe(3);
    expect(schema.definitions.rerun_unavailable.properties.unavailable.enum).toContain("not-recorded");
    expect(finalStats.instances.items.properties.provenance.$ref).toBe("#/definitions/provenance");
    expect(schema.oneOf[1].properties.provenance.$ref).toBe("#/definitions/provenance");
    expect(schema.definitions.provenance.additionalProperties).toBe(false);
    expect(schema.definitions.provenance_attempt.properties.session_id.type).toEqual(["string", "null"]);
    expect(schema.definitions.provenance_attempt.required).not.toContain("session_id");
    expect(standardKeywordShapes(schema)).toBe(true);
  });

  test("validates ask.completed events and schema required fields", async () => {
    const schema = JSON.parse(await readFile("docs/output-protocol.schema.json", "utf8"));
    const event = {
      type: "ask.completed",
      ts: "now",
      run_id: "ask-1",
      status: "completed",
      pr: 1,
      answer: "answer",
      citations: [{ path: "src/a.ts", line: 1, quote: "source" }],
      dropped_citations: 0,
      uncited: false,
      answer_truncated: false,
      limitations: [],
      usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
      cost_usd: 0.01,
      cost_complete: true,
      exit_code: 0,
    };
    expect(() => validateOutputEvent(event as never)).not.toThrow();
    expect(validOutputSchema(event, schema, schema)).toBe(true);
    const aborted = { ...event, status: "aborted", exit_code: 130 };
    expect(() => validateOutputEvent(aborted as never)).not.toThrow();
    expect(validOutputSchema(aborted, schema, schema)).toBe(true);
    const { answer: _answer, ...missingAnswer } = event;
    expect(validOutputSchema(missingAnswer, schema, schema)).toBe(false);
    expect(() => validateOutputEvent({ ...event, exit_code: 3 } as never)).toThrow("invalid ask output");
    expect(() => validateOutputEvent({ ...event, status: "partial" } as never)).toThrow("invalid ask status");
    const { pr: _pr, ...missingPr } = event;
    expect(() => validateOutputEvent(missingPr as never)).not.toThrow();
    expect(validOutputSchema(missingPr, schema, schema)).toBe(true);
  });

  test("accepts cap telemetry and rejects malformed cap fields", () => {
    const lines: string[] = [];
    const sink = new JsonEventSink({ runId: "caps", write: (line) => lines.push(line) });
    sink.emit({
      type: "run.started",
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan: {
        chunks: 1,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    expect(sink.emit({ type: "heartbeat", turns: 2, max_turns: 3 })).toBe(true);
    expect(
      sink.emit({
        type: "task.completed",
        reviewer: "correctness",
        chunk: 1,
        sample: 1,
        duration_ms: 1,
        findings_n: 0,
        completed: 1,
        total: 1,
        remaining_est_ms: 0,
        timed_out: true,
        finalized_after_cap: false,
      }),
    ).toBe(true);
    expect(
      sink.emit({
        type: "run.completed",
        stats: { chunks_reused: 0, findings_n: 0, timed_out: 1, finalized_after_cap: 0 },
        exit_code: 0,
      }),
    ).toBe(true);
    expect(lines).toHaveLength(4);
    const invalid = new JsonEventSink({ runId: "invalid-caps", write: () => undefined });
    invalid.emit({
      type: "run.started",
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan: {
        chunks: 0,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    expect(() => invalid.emit({ type: "heartbeat", turns: 1.5 } as never)).toThrow("invalid heartbeat turns");
    expect(() => invalid.emit({ type: "heartbeat", max_turns: 0 } as never)).toThrow(
      "invalid heartbeat max_turns",
    );
    expect(() => invalid.emit({ type: "task.completed", timed_out: 1 } as never)).toThrow(
      "invalid timed_out",
    );
    expect(() => invalid.emit({ type: "task.completed", finalized_after_cap: "yes" } as never)).toThrow(
      "invalid finalized_after_cap",
    );
    expect(() => invalid.emit({ type: "task.completed", usage: { input: -1 } } as never)).toThrow(
      "invalid usage",
    );
    expect(() =>
      invalid.emit({ type: "run.completed", stats: { findings_n: 0, usage: { input: -1 } } } as never),
    ).toThrow("invalid usage");
    expect(() =>
      invalid.emit({
        type: "run.completed",
        stats: { findings_n: 0, instances: [{ timed_out: -1 }] },
      } as never),
    ).toThrow("invalid cap stats");
    expect(() =>
      invalid.emit({
        type: "run.failed",
        error: "x",
        stats: { findings_n: 0, instances: [{ finalized_after_cap: 1.5 }] },
      } as never),
    ).toThrow("invalid cap stats");
  });

  test("skips oversized persistence without disabling later events", () => {
    const persisted: string[] = [];
    const warnings: string[] = [];
    const sink = new JsonEventSink({
      runId: "oversized",
      write: () => undefined,
      persist: (event) => persisted.push(event.type),
      warn: (warning) => warnings.push(warning),
    });
    sink.emit({
      type: "run.started",
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan: {
        chunks: 0,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    sink.emit({ type: "heartbeat", stage: "x".repeat(300_000) });
    sink.emit({ type: "run.completed", stats: { chunks_reused: 0, findings_n: 0 }, exit_code: 0 });
    expect(persisted).toEqual(["run.started", "run.completed"]);
    expect(warnings).toEqual(["warning: event persistence skipped: output event too large"]);
  });
  test("persistence failure is fail-stop while output continues", () => {
    const lines: string[] = [];
    const persisted: string[] = [];
    const warnings: string[] = [];
    let calls = 0;
    const sink = new JsonEventSink({
      runId: "rejected",
      write: (line) => lines.push(line),
      persist: (event) => {
        calls += 1;
        if (event.type === "task.completed") throw new Error("disk down");
        persisted.push(event.type);
      },
      warn: (warning) => warnings.push(warning),
    });
    sink.emit({
      type: "run.started",
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan: {
        chunks: 1,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    sink.emit({
      type: "task.completed",
      reviewer: "correctness",
      chunk: 1,
      sample: 1,
      duration_ms: 1,
      findings_n: 0,
      completed: 1,
      total: 1,
      remaining_est_ms: 0,
    });
    sink.emit({ type: "run.completed", stats: { chunks_reused: 0, findings_n: 0 }, exit_code: 0 });
    expect(lines.map((line) => JSON.parse(line).type)).toEqual([
      "run.started",
      "task.completed",
      "run.completed",
    ]);
    expect(persisted).toEqual(["run.started"]);
    expect(calls).toBe(2);
    expect(warnings).toEqual(["warning: event persistence unavailable: Error: disk down"]);
  });

  test("delayed persistence stops draining after its first failure", () => {
    const persisted: string[] = [];
    const sink = new JsonEventSink({ runId: "delayed", write: () => undefined });
    sink.emit({
      type: "run.started",
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan: {
        chunks: 1,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    sink.emit({
      type: "task.completed",
      reviewer: "correctness",
      chunk: 1,
      sample: 1,
      duration_ms: 1,
      findings_n: 0,
      completed: 1,
      total: 1,
      remaining_est_ms: 0,
    });
    sink.setPersistence((event) => {
      if (event.type === "task.completed") throw new Error("disk down");
      persisted.push(event.type);
    });
    sink.emit({ type: "run.completed", stats: { chunks_reused: 0, findings_n: 0 }, exit_code: 0 });
    expect(persisted).toEqual(["run.started"]);
  });

  test("validates cache provenance while accepting legacy events", async () => {
    const lines: string[] = [];
    const sink = new JsonEventSink({ runId: "r1", write: (line) => lines.push(line) });
    const plan = {
      chunks: 1,
      reviewers: [],
      samples: { correctness: 0, guidelines: 0, security: 0 },
      review_runs: 0,
    };
    sink.emit({
      type: "run.started",
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan,
    });
    expect(
      sink.emit({
        type: "task.completed",
        reviewer: "correctness",
        chunk: 1,
        sample: 1,
        duration_ms: 0,
        findings_n: 0,
        completed: 1,
        total: 1,
        remaining_est_ms: 0,
        reused: true,
      }),
    ).toBe(true);
    expect(sink.emit({ type: "finding.added", finding: finding(), cache_run_id: "abcdefgh-cache" })).toBe(
      true,
    );
    expect(sink.emit({ type: "finding.added", finding: finding() })).toBe(true);
    const schema = JSON.parse(await readFile("docs/output-protocol.schema.json", "utf8"));
    const [cacheHit, ordinary] = lines
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === "finding.added");
    expect(validOutputSchema(cacheHit, schema, schema)).toBe(true);
    expect(validOutputSchema(ordinary, schema, schema)).toBe(true);
    expect(validOutputSchema({ ...cacheHit, cache_run_id: 1 }, schema, schema)).toBe(false);
    expect(() => sink.emit({ type: "task.completed", reused: "yes" } as never)).toThrow("invalid reused");
    expect(() => sink.emit({ type: "finding.added", finding: finding(), cache_run_id: 1 } as never)).toThrow(
      "invalid cache_run_id",
    );
    expect(() =>
      sink.emit({ type: "finding.added", finding: finding(), cache_run_id: "a".repeat(256) }),
    ).toThrow("invalid cache_run_id");
    expect(sink.emit({ type: "heartbeat" } as never)).toBe(true);
    expect(sink.emit({ type: "run.completed", stats: { findings_n: 0 } } as never)).toBe(true);
  });

  test("heartbeat accepts a bounded task_id and rejects empty/oversized/non-string, schema parity exact", async () => {
    const schema = JSON.parse(await readFile("docs/output-protocol.schema.json", "utf8"));
    expect(schema.oneOf[1].properties.task_id).toEqual({ type: "string" });
    const lines: string[] = [];
    const sink = new JsonEventSink({ runId: "task-ids", write: (line) => lines.push(line) });
    sink.emit({
      type: "run.started",
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan: {
        chunks: 1,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    expect(
      sink.emit({
        type: "heartbeat",
        reviewer: "correctness",
        task_id: "correctness:1",
        turns: 1,
        max_turns: 40,
      }),
    ).toBe(true);
    expect(sink.emit({ type: "heartbeat", reviewer: "correctness", turns: 2, max_turns: 40 })).toBe(true);
    const [withId, withoutId] = lines
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === "heartbeat");
    expect(validOutputSchema(withId, schema, schema)).toBe(true);
    expect(validOutputSchema(withoutId, schema, schema)).toBe(true);
    expect(() => sink.emit({ type: "heartbeat", task_id: "" } as never)).toThrow("invalid heartbeat task_id");
    expect(() => sink.emit({ type: "heartbeat", task_id: 1 } as never)).toThrow("invalid heartbeat task_id");
    expect(() => sink.emit({ type: "heartbeat", task_id: "a".repeat(256) } as never)).toThrow(
      "invalid heartbeat task_id",
    );
  });

  test("validates task and completed-instance provenance while preserving legacy events", async () => {
    const schema = JSON.parse(await readFile("docs/output-protocol.schema.json", "utf8"));
    const provenance = {
      location: {
        file: "src/output/protocol.ts",
        ranges: [{ start: 1, end: 2 }],
        ranges_truncated: true,
        owned_added: [{ start: 2, end: 2 }],
      },
      attempts: [
        {
          ordinal: 1,
          purpose: "initial",
          outcome: "success",
          usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
          usage_complete: true,
          session_id: null,
          application_prompt: { bytes: 7, sha256: "a".repeat(64) },
          first_step_usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
          tool_evidence: [
            {
              name: "lean-ctx.read",
              status: "completed",
              input_bytes: 8,
              input_sha256: "b".repeat(64),
              input: { path: "src/output/protocol.ts" },
              input_omitted: false,
              input_truncated: false,
            },
          ],
          tool_evidence_truncated: true,
        },
      ],
    };
    const start = (lines: string[]) => {
      const sink = new JsonEventSink({ runId: "provenance", write: (line) => lines.push(line) });
      sink.emit({
        type: "run.started",
        mode: "branch",
        repo: "owner/repo",
        profile: "standard",
        reason: "test",
        plan: {
          chunks: 1,
          reviewers: [],
          samples: { correctness: 0, guidelines: 0, security: 0 },
          review_runs: 0,
        },
      });
      return sink;
    };
    const task = {
      type: "task.completed",
      reviewer: "correctness",
      chunk: 1,
      sample: 1,
      duration_ms: 1,
      findings_n: 0,
      completed: 1,
      total: 1,
      remaining_est_ms: 0,
      provenance,
    } as const;
    const lines: string[] = [];
    const sink = start(lines);
    expect(sink.emit(task as never)).toBe(true);
    expect(
      sink.emit({
        type: "run.completed",
        stats: {
          chunks_reused: 0,
          findings_n: 0,
          instances: [{ reviewer: "correctness", chunk: 1, sample: 1, tokens_est: 1, provenance }] as never,
        },
        exit_code: 0,
      }),
    ).toBe(true);
    for (const line of lines.slice(1)) expect(validOutputSchema(JSON.parse(line), schema, schema)).toBe(true);

    const legacyLines: string[] = [];
    const { provenance: _provenance, ...legacyTask } = task;
    expect(start(legacyLines).emit(legacyTask)).toBe(true);
    const metadata = {
      ...provenance,
      attempts: [
        {
          ...provenance.attempts[0],
          effective_effort: "medium",
          variant_downgraded: true,
          backend: "direct",
          endpoint: "https://example.test/v1",
          provider: "openai",
          cost_reported: 0.25,
          variant_ignored: true,
        },
      ],
    };
    expect(start([]).emit({ ...task, provenance: metadata } as never)).toBe(true);

    const invalidPath = structuredClone(provenance);
    invalidPath.location.file = "../protocol.ts";
    const invalidRange = structuredClone(provenance);
    invalidRange.location.ranges[0] = { start: 2, end: 1 };
    const invalidRangesTruncated = structuredClone(provenance);
    invalidRangesTruncated.location.ranges_truncated = "yes" as never;
    const invalidAttempt = structuredClone(provenance);
    const [invalidAttemptEntry] = invalidAttempt.attempts;
    if (!invalidAttemptEntry) throw new Error("test fixture has no attempt");
    invalidAttemptEntry.ordinal = 0;
    const invalidPrompt = structuredClone(provenance);
    const [invalidPromptEntry] = invalidPrompt.attempts;
    if (!invalidPromptEntry) throw new Error("test fixture has no attempt");
    invalidPromptEntry.application_prompt.bytes = -1;
    const invalidTool = structuredClone(provenance);
    const [invalidToolAttempt] = invalidTool.attempts;
    const [invalidToolEntry] = invalidToolAttempt?.tool_evidence ?? [];
    if (!invalidToolEntry) throw new Error("test fixture has no tool evidence");
    invalidToolEntry.input = { path: 1 } as never;
    const invalidMetadata = structuredClone(metadata);
    const [invalidMetadataAttempt] = invalidMetadata.attempts;
    if (!invalidMetadataAttempt) throw new Error("test fixture has no attempt");
    invalidMetadataAttempt.variant_ignored = "true" as never;
    for (const invalid of [
      invalidPath,
      invalidRange,
      invalidRangesTruncated,
      invalidAttempt,
      invalidPrompt,
      invalidTool,
      invalidMetadata,
    ])
      expect(() => start([]).emit({ ...task, provenance: invalid } as never)).toThrow();
  });

  test("validates run.completed cache accounting", () => {
    const start = () => {
      const sink = new JsonEventSink({ runId: "r1", write: () => undefined });
      sink.emit({
        type: "run.started",
        mode: "branch",
        repo: "owner/repo",
        profile: "standard",
        reason: "test",
        plan: {
          chunks: 0,
          reviewers: [],
          samples: { correctness: 0, guidelines: 0, security: 0 },
          review_runs: 0,
        },
      });
      return sink;
    };
    const completed = (cache: Record<string, unknown>) =>
      start().emit({
        type: "run.completed",
        stats: { chunks_reused: 0, findings_n: 0, cache, tasks_reused: 1, tasks_total: 2 } as never,
        exit_code: 0,
      });
    for (const cache of [
      { status: "active", reason: null, reused: 1, total: 2 },
      { status: "off", reason: "--no-cache", reused: 0, total: 2 },
      { status: "write_skipped", reason: "backend", reused: 0, total: 2 },
      {
        status: "written",
        reason: null,
        reused: 0,
        total: 2,
        written: 2,
        rejected: 0,
        miss_components: { "policy_parts.recall": 1 },
        rejections: { rebase: 0 },
      },
      {
        status: "partial",
        reason: null,
        reused: 0,
        total: 2,
        written: 1,
        rejected: 1,
        miss_components: { "policy_parts.recall": 1 },
        rejections: { rebase: 1 },
      },
      { status: "skipped", reason: "diagnostics unavailable", reused: 0, total: 2, written: 0, rejected: 2 },
    ] as const)
      expect(completed(cache)).toBe(true);
    for (const map of ["miss_components", "rejections"] as const) {
      for (const value of [
        null,
        "invalid",
        { valid: "1" },
        { valid: 0.5 },
        { valid: -1 },
        { ["x".repeat(201)]: 1 },
        Object.fromEntries(Array.from({ length: 65 }, (_, index) => [String(index), 1])),
      ])
        expect(() =>
          completed({ status: "partial", reason: null, reused: 0, total: 0, [map]: value }),
        ).toThrow("invalid cache");
    }
    for (const cache of [
      { status: "bad", reason: null, reused: 0, total: 0 },
      { status: "active", reason: 1, reused: 0, total: 0 },
      { status: "active", reason: null, reused: -1, total: 0 },
      { status: "active", reason: null, reused: 2, total: 1 },
      { status: "written", reason: null, reused: 0, total: 0, written: -1 },
      { status: "partial", reason: null, reused: 0, total: 0, rejected: 0.5 },
    ])
      expect(() => completed(cache)).toThrow("invalid cache");
    for (const stats of [
      { tasks_reused: 2, tasks_total: 1 },
      { tasks_reused: -1, tasks_total: 0 },
      { tasks_reused: 0, tasks_total: 0.5 },
    ])
      expect(() =>
        start().emit({ type: "run.completed", stats: { findings_n: 0, ...stats } as never, exit_code: 0 }),
      ).toThrow();
    expect(() =>
      start().emit({
        type: "run.completed",
        stats: {
          chunks_reused: 0,
          findings_n: 0,
          cache: { status: "active", reason: null, reused: 0, total: 0 },
        },
        exit_code: 0,
      }),
    ).not.toThrow();
  });

  test("documents cache accounting schema", async () => {
    const schema = JSON.parse(await readFile("docs/output-protocol.schema.json", "utf8"));
    const completed = {
      type: "run.completed",
      ts: "2026-01-01T00:00:00.000Z",
      run_id: "cache",
      stats: {
        chunks_reused: 0,
        findings_n: 0,
        cache: {
          status: "partial",
          reason: null,
          reused: 1,
          total: 2,
          written: 1,
          rejected: 1,
          miss_components: { "policy_parts.recall": 1 },
          rejections: { rebase: 1 },
        },
      },
      exit_code: 0,
    };
    expect(validOutputSchema(completed, schema, schema)).toBe(true);
    const cacheDiagnostics = [
      ["written", (value: number) => value],
      ["rejected", (value: number) => value],
      ["miss_components", (value: number) => ({ component: value })],
      ["rejections", (value: number) => ({ component: value })],
    ] as const;
    for (const [field, value] of cacheDiagnostics) {
      expect(
        validOutputSchema(
          {
            ...completed,
            stats: {
              ...completed.stats,
              cache: { ...completed.stats.cache, [field]: value(Number.MAX_SAFE_INTEGER) },
            },
          },
          schema,
          schema,
        ),
      ).toBe(true);
      expect(
        validOutputSchema(
          {
            ...completed,
            stats: {
              ...completed.stats,
              cache: { ...completed.stats.cache, [field]: value(Number.MAX_SAFE_INTEGER + 1) },
            },
          },
          schema,
          schema,
        ),
      ).toBe(false);
    }
    for (const status of ["off", "active", "write_skipped", "written", "partial", "skipped"])
      expect(
        validOutputSchema(
          { ...completed, stats: { ...completed.stats, cache: { ...completed.stats.cache, status } } },
          schema,
          schema,
        ),
      ).toBe(true);
    expect(
      validOutputSchema(
        {
          ...completed,
          stats: {
            ...completed.stats,
            cache: { status: "active", reason: null, reused: 0, total: 0 },
          },
        },
        schema,
        schema,
      ),
    ).toBe(true);
    for (const cache of [
      { ...completed.stats.cache, status: "unknown" },
      { ...completed.stats.cache, reused: -1 },
      { ...completed.stats.cache, written: -1 },
      { ...completed.stats.cache, rejected: -1 },
      { ...completed.stats.cache, miss_components: { component: -1 } },
      { ...completed.stats.cache, rejections: { component: 0.5 } },
      { ...completed.stats.cache, miss_components: { "": 1 } },
      { ...completed.stats.cache, rejections: { ["x".repeat(201)]: 1 } },
      {
        ...completed.stats.cache,
        miss_components: Object.fromEntries(Array.from({ length: 65 }, (_, index) => [String(index), 1])),
      },
      { ...completed.stats.cache, extra: 1 },
    ])
      expect(validOutputSchema({ ...completed, stats: { ...completed.stats, cache } }, schema, schema)).toBe(
        false,
      );
  });

  test("validates serialized terminal prefix-cache stats and legacy events", async () => {
    const schema = JSON.parse(await readFile("docs/output-protocol.schema.json", "utf8"));
    const terminal = (type: "run.completed" | "run.failed", stats: Record<string, unknown>) => {
      const lines: string[] = [];
      const sink = new JsonEventSink({ runId: type, write: (line) => lines.push(line) });
      sink.emit({
        type: "run.started",
        mode: "branch",
        repo: "owner/repo",
        profile: "standard",
        reason: "test",
        plan: {
          chunks: 0,
          reviewers: [],
          samples: { correctness: 0, guidelines: 0, security: 0 },
          review_runs: 0,
        },
      });
      sink.emit(
        type === "run.completed"
          ? { type, stats: { chunks_reused: 0, findings_n: 0, ...stats }, exit_code: 0 }
          : { type, error: "failed", stats: { chunks_reused: 0, findings_n: 0, ...stats } },
      );
      return JSON.parse(lines[1] ?? "{}");
    };
    for (const type of ["run.completed", "run.failed"] as const)
      for (const value of [true, false])
        expect(() =>
          terminal(type, {
            timed_out: 1,
            finalized_after_cap: 0,
            instances: [{ timed_out: value, finalized_after_cap: value }],
          }),
        ).not.toThrow();
    for (const type of ["run.completed", "run.failed"] as const)
      for (const stats of [{ timed_out: -1 }, { finalized_after_cap: 0.5 }, { timed_out: true }])
        expect(() => terminal(type, stats)).toThrow("invalid cap stats");
    for (const type of ["run.completed", "run.failed"] as const)
      for (const stats of [
        { instances: [{ timed_out: 1 }] },
        { instances: [{ finalized_after_cap: "true" }] },
      ])
        expect(() => terminal(type, stats)).toThrow("invalid cap stats");
    const zero = terminal("run.completed", { prefix_cache_hits: 0, prefix_cache_measured: 1 });
    const hit = terminal("run.failed", { prefix_cache_hits: 1, prefix_cache_measured: 1 });
    const legacy = terminal("run.completed", {});
    for (const event of [zero, hit, legacy]) expect(validOutputSchema(event, schema, schema)).toBe(true);
    expect(
      validOutputSchema({ ...zero, stats: { ...zero.stats, prefix_cache_hits: -1 } }, schema, schema),
    ).toBe(false);
    expect(
      validOutputSchema({ ...zero, stats: { ...zero.stats, prefix_cache_hits: 0.5 } }, schema, schema),
    ).toBe(false);
    expect(
      validOutputSchema(
        { ...zero, stats: { ...zero.stats, prefix_cache_hits: 1, prefix_cache_measured: 0 } },
        schema,
        schema,
      ),
    ).toBe(true);
    expect(
      validOutputSchema(
        { ...zero, stats: { chunks_reused: 0, findings_n: 0, prefix_cache_hits: 0 } },
        schema,
        schema,
      ),
    ).toBe(false);
    expect(() => terminal("run.completed", { prefix_cache_hits: 1 })).toThrow("invalid prefix cache counts");
    expect(() => terminal("run.completed", { prefix_cache_hits: 2, prefix_cache_measured: 1 })).toThrow(
      "invalid prefix cache counts",
    );
    expect(
      JSON.parse(
        serializeFinalJson({
          run: { id: "final", mode: "branch", repo: "owner/repo" },
          profile: { name: "standard", reason: "test" },
          plan: {
            chunks: 0,
            reviewers: [],
            samples: { correctness: 0, guidelines: 0, security: 0 },
            review_runs: 0,
          },
          findings: [],
          skipped: {},
          stats: {
            chunks_reused: 0,
            findings_n: 0,
            prefix_cache_hits: 0,
            prefix_cache_measured: 0,
          },
          exit_code: 0,
        }),
      ).stats,
    ).toMatchObject({ prefix_cache_hits: 0, prefix_cache_measured: 0 });
  });

  test("supports partial task counts while preserving legacy output", async () => {
    const schema = JSON.parse(await readFile("docs/output-protocol.schema.json", "utf8"));
    const partial: FinalJsonOutput = {
      run: { id: "partial", mode: "branch", repo: "owner/repo" },
      profile: { name: "standard", reason: "test" },
      plan: {
        chunks: 1,
        reviewers: ["correctness"],
        samples: { correctness: 1, guidelines: 0, security: 0 },
        review_runs: 1,
      },
      findings: [],
      skipped: {},
      stats: {
        chunks_reused: 0,
        findings_n: 0,
        task_counts: { planned: 3, completed: 2, successful: 1, failed: 1 },
      },
      exit_code: 2,
      status: "partial",
    };
    const parsed = JSON.parse(serializeFinalJson(partial));
    expect(parsed).toEqual(partial);
    expect(validOutputSchema(parsed, schema, schema)).toBe(true);

    const legacy: FinalJsonOutput = {
      ...partial,
      stats: { chunks_reused: 0, findings_n: 0 },
    };
    expect(validOutputSchema(JSON.parse(serializeFinalJson(legacy)), schema, schema)).toBe(true);

    const lines: string[] = [];
    const sink = new JsonEventSink({ runId: "partial", write: (line) => lines.push(line) });
    sink.emit({
      type: "run.started",
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan: partial.plan,
    });
    expect(
      sink.emit({
        type: "run.completed",
        stats: partial.stats,
        status: "partial",
        exit_code: 2,
      }),
    ).toBe(true);
    expect(validOutputSchema(JSON.parse(lines[1] ?? "{}"), schema, schema)).toBe(true);

    for (const task_counts of [
      { planned: -1, completed: 0, successful: 0, failed: 0 },
      { planned: 1, completed: 0.5, successful: 0, failed: 0 },
      { planned: Number.MAX_SAFE_INTEGER + 1, completed: 0, successful: 0, failed: 0 },
      { planned: 1, completed: 1, successful: 1, failed: 1 },
      { planned: 1, completed: 2, successful: 1, failed: 0 },
      { planned: 1, completed: 1, successful: 1, failed: 0, reused: 1 },
    ])
      expect(() =>
        serializeFinalJson({ ...partial, stats: { ...partial.stats, task_counts } } as never),
      ).toThrow("invalid task counts");
    for (const task_counts of [
      { planned: -1, completed: 0, successful: 0, failed: 0 },
      { planned: 1, completed: 0.5, successful: 0, failed: 0 },
      { planned: Number.MAX_SAFE_INTEGER + 1, completed: 0, successful: 0, failed: 0 },
      { planned: 1, completed: 1, successful: 1, failed: 0, reused: 1 },
    ])
      expect(validOutputSchema({ ...parsed, stats: { ...parsed.stats, task_counts } }, schema, schema)).toBe(
        false,
      );
    expect(() => serializeFinalJson({ ...partial, status: "failed" as never })).toThrow("invalid run status");
    expect(validOutputSchema({ ...parsed, status: "failed" }, schema, schema)).toBe(false);
  });

  test("validates bounded documentation output in final JSON and independently persistable events", async () => {
    const schema = JSON.parse(await readFile("docs/output-protocol.schema.json", "utf8"));
    const documentation: DocumentationOutput = {
      schema_version: 1,
      enabled: true,
      citations: [
        {
          finding_id: "finding",
          candidate_id: "candidate",
          group_id: "group",
          digest: "digest",
          receipt_digest: "receipt",
          claims: [{ claim_id: "claim", evidence_id: "evidence" }],
        },
      ],
      evidence: [
        {
          evidence_id: "evidence",
          source_id: "source",
          library_id: "library",
          version: "1",
          excerpt: "safe excerpt",
          content_sha256: "hash",
          retrieved_at: "2026-01-01T00:00:00.000Z",
        },
      ],
      omitted: { citations: 0, evidence: 0 },
    };
    expect(() => validateDocumentationOutput(documentation)).not.toThrow();
    const event = {
      type: "documentation.updated",
      ts: "2026-01-01T00:00:00.000Z",
      run_id: "documentation",
      documentation,
    } as const;
    expect(() => validateOutputEvent(event)).not.toThrow();
    expect(validOutputSchema(event, schema, schema)).toBe(true);

    const suppression_reasons = {
      inventory_complete: false,
      task_counts: { planned: 1, completed: 1, successful: 0, failed: 1 },
      candidates: { repository_only: 0, external: 0, unknown: 1 },
      claims: 0,
      assessments: { affirmative: 0, negative: 0, unknown: 0, missing: 0 },
      http: { attempted: 0, deduped: 0, failures: 0, omitted: 0, unusable: 0 },
      qualified_findings: 0,
      suppressed_candidates: 1,
      suppression_reasons: {
        incomplete: 0,
        unknown: 1,
        missing_assessment: 0,
        missing_evidence: 0,
        duplicate: 0,
        overflow: 0,
        disabled: 0,
        unresolved: 0,
        capped: 0,
        failed: 0,
        aborted: 0,
        other: 0,
      },
    };
    const legacyDocumentation = { ...documentation, diagnostics: suppression_reasons };
    expect(validOutputSchema({ ...event, documentation: legacyDocumentation }, schema, schema)).toBe(true);
    const currentDocumentation = {
      ...legacyDocumentation,
      diagnostics: {
        ...suppression_reasons,
        suppression_reasons: {
          ...suppression_reasons.suppression_reasons,
          malformed_invalid_json: 0,
          malformed_not_array_or_length: 0,
          malformed_candidate_ids: 0,
          invalid_candidate_schema: 1,
          invalid_claim_schema: 1,
          repository_only_claims: 1,
          package_not_approved: 1,
          ambiguous_version: 1,
          attribution: 1,
        },
      },
    };
    expect(validOutputSchema({ ...event, documentation: currentDocumentation }, schema, schema)).toBe(true);
    expect(() => validateOutputEvent({ ...event, documentation: currentDocumentation })).not.toThrow();
    const badDocumentation = structuredClone(currentDocumentation);
    Object.assign(badDocumentation.diagnostics.suppression_reasons, { unexpected: 1 });
    expect(() => validateOutputEvent({ ...event, documentation: badDocumentation })).toThrow();
    expect(validOutputSchema({ ...event, documentation: badDocumentation }, schema, schema)).toBe(false);
    const schemaReasons = schema.definitions.documentation_diagnostics.properties.suppression_reasons;
    expect(schemaReasons.required).not.toContain("malformed_invalid_json");
    expect(schemaReasons.properties.malformed_invalid_json).toEqual({ type: "integer", minimum: 0 });
    expect(schemaReasons.properties.malformed_not_array_or_length).toEqual({ type: "integer", minimum: 0 });
    expect(schemaReasons.properties.malformed_candidate_ids).toEqual({ type: "integer", minimum: 0 });
    const final: FinalJsonOutput = {
      run: { id: "documentation", mode: "branch", repo: "owner/repo" },
      profile: { name: "standard", reason: "test" },
      plan: {
        chunks: 0,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
      findings: [],
      skipped: {},
      stats: { chunks_reused: 0, findings_n: 0 },
      documentation,
      exit_code: 0,
    };
    expect(JSON.parse(serializeFinalJson(final)).documentation).toEqual(documentation);
    expect(() => validateDocumentationOutput({ ...documentation, error: "raw response" })).toThrow(
      "invalid documentation output",
    );
    const citation = documentation.citations[0];
    const evidence = documentation.evidence[0];
    if (!citation || !evidence) throw new Error("missing documentation fixture");
    expect(() =>
      validateOutputEvent({
        ...event,
        documentation: {
          ...documentation,
          citations: [{ ...citation, claims: [{ claim_id: "claim", evidence_id: "missing" }] }],
        },
      } as never),
    ).toThrow("invalid documentation output");
    expect(() =>
      validateOutputEvent({
        ...event,
        documentation: {
          ...documentation,
          evidence: [{ ...evidence, excerpt: "x".repeat(DOCUMENTATION_OUTPUT_MAX_BYTES) }],
        },
      } as never),
    ).toThrow("invalid documentation output");
    expect(
      validOutputSchema(
        { ...event, documentation: { ...documentation, error: "raw response" } },
        schema,
        schema,
      ),
    ).toBe(false);
    expect(
      validOutputSchema(
        { ...event, type: "documentation.updated", documentation: undefined },
        schema,
        schema,
      ),
    ).toBe(false);
  });
});

function finding(): Finding {
  return {
    id: "id1",
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "a.ts",
    line: 1,
    title: "T",
    body: "B",
    confidence: 0.9,
    fingerprint: "f".repeat(40),
    verdict: "real",
    seen_in: { count: 1, total: 2 },
  };
}

function validOutputSchema(
  value: unknown,
  schema: unknown,
  root: unknown,
  context: Record<string, unknown> = record(value) ?? {},
): boolean {
  const rule = record(schema);
  const document = record(root);
  if (!rule || !document) return false;
  if (typeof rule.$ref === "string")
    return validOutputSchema(
      value,
      rule.$ref
        .split("/")
        .slice(1)
        .reduce<unknown>((node, key) => record(node)?.[key], document),
      document,
      context,
    );
  if (rule.not !== undefined) return !validOutputSchema(value, rule.not, document, context);
  if (rule.const !== undefined && value !== rule.const) return false;
  if (Array.isArray(rule.enum) && !rule.enum.includes(value)) return false;
  if (
    Array.isArray(rule.oneOf) &&
    rule.oneOf.filter((branch) => validOutputSchema(value, branch, document, context)).length !== 1
  )
    return false;
  if (
    Array.isArray(rule.type)
      ? !rule.type.some((type) => matchesType(value, type))
      : rule.type && !matchesType(value, rule.type)
  )
    return false;
  if (typeof rule.minimum === "number" && (typeof value !== "number" || value < rule.minimum)) return false;
  if (typeof rule.minLength === "number" && typeof value === "string" && value.length < rule.minLength)
    return false;
  if (typeof rule.maxLength === "number" && typeof value === "string" && value.length > rule.maxLength)
    return false;
  if (typeof rule.pattern === "string" && typeof value === "string" && !new RegExp(rule.pattern).test(value))
    return false;
  const dataMaximum = record(rule.maximum)?.$data;
  const maximum =
    typeof rule.maximum === "number"
      ? rule.maximum
      : typeof dataMaximum === "string"
        ? context[dataMaximum.split("/").at(-1) ?? ""]
        : undefined;
  if (typeof value === "number" && typeof maximum === "number" && value > maximum) return false;
  if (rule.type === "array")
    return (
      Array.isArray(value) && value.every((item) => validOutputSchema(item, rule.items, document, context))
    );
  const output = record(value);
  if (!output) return rule.type !== "object";
  if (typeof rule.maxProperties === "number" && Object.keys(output).length > rule.maxProperties) return false;
  if (
    Array.isArray(rule.required) &&
    rule.required.some((key) => typeof key !== "string" || !(key in output))
  )
    return false;
  for (const condition of (rule.allOf as unknown[] | undefined) ?? []) {
    const branch = record(condition);
    if (!branch) return false;
    const applies = branch.if === undefined || validOutputSchema(output, branch.if, document, output);
    if (applies && branch.then !== undefined && !validOutputSchema(output, branch.then, document, output))
      return false;
    if (!applies && branch.else !== undefined && !validOutputSchema(output, branch.else, document, output))
      return false;
  }
  const properties = record(rule.properties) ?? {};
  return Object.entries(output).every(([key, item]) => {
    if (rule.propertyNames !== undefined && !validOutputSchema(key, rule.propertyNames, document, output))
      return false;
    const property = properties[key];
    return property === undefined
      ? rule.additionalProperties !== false &&
          (rule.additionalProperties === undefined ||
            validOutputSchema(item, rule.additionalProperties, document, output))
      : validOutputSchema(item, property, document, output);
  });
}

function matchesType(value: unknown, type: unknown): boolean {
  return (
    (type === "integer" && typeof value === "number" && Number.isInteger(value)) ||
    (type === "number" && typeof value === "number") ||
    (type === "string" && typeof value === "string") ||
    (type === "boolean" && typeof value === "boolean") ||
    (type === "array" && Array.isArray(value)) ||
    (type === "object" && record(value) !== undefined) ||
    (type === "null" && value === null)
  );
}

function standardKeywordShapes(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(standardKeywordShapes);
  const node = record(value);
  if (!node) return true;
  if ("$data" in node) return false;
  for (const key of ["maximum", "minimum"] as const)
    if (node[key] !== undefined && typeof node[key] !== "number") return false;
  return Object.values(node).every(standardKeywordShapes);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
