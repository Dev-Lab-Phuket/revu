import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryProvider } from "../src/memory/provider.ts";
import { RunFailure, type RunOptions, type Runner } from "../src/runner/runner.ts";
import {
  type DocumentationInventoryResult,
  documentationCandidateDigest,
  documentationReceiptDigest,
  inventoryGroupId,
} from "../src/stages/documentation.ts";
import {
  executePreparedFixCheck,
  partialFixCheck,
  plannedFixCheckModelTasks,
  prepareFixCheck,
  runFixCheckStage,
} from "../src/stages/fixcheck.ts";
import { StateDb } from "../src/state/db.ts";
import { inlineBody } from "../src/vcs/provider.ts";

const repo = "o/r";
const ref = { repo, number: 1 };

const lifecycleBefore = "dev_begin_transaction\ndev_ensure_db_published\ndev_unlock\n";
const lifecycleAfter =
  "dev_begin_transaction\ndev_ensure_db_published\nSESSION_TRANSACTION=\nROLLBACK_ARMED=0\ndev_unlock\n";

test("adjacent lifecycle repair verifies the unchanged anchor and acknowledges once", async () => {
  await repoWith(lifecycleBefore, lifecycleAfter, "disarm rollback", async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const provider = {
      ...events.provider,
      originalRefExcerpt: async (_ref: unknown, input: { sha: string }) => ({
        status: "ok" as const,
        start_line: 1,
        end_line: input.sha === oldSha ? 3 : 5,
        text: input.sha === oldSha ? lifecycleBefore : lifecycleAfter,
      }),
    };
    const delegate = runnerFor("fixed", 2, events);
    const runner: Runner = {
      ...delegate,
      run: async (options) => {
        expect(options.prompt).toContain("SESSION_TRANSACTION=");
        expect(options.prompt).toContain("ROLLBACK_ARMED=0");
        expect(options.prompt).toContain("dev_ensure_db_published");
        return delegate.run(options);
      },
    };
    try {
      const prepared = await prepareFixCheck({
        ...base(dir, state, oldSha, newSha),
        provider: provider as never,
        runner,
        shouldApplyEffects: false,
      });
      expect(prepared.batches).toHaveLength(1);
      expect(events.runnerCalls).toBe(0);
      const result = await stage(
        dir,
        state,
        oldSha,
        newSha,
        provider,
        Object.assign(runner, { fixStatus: "fixed" }),
      );
      expect(result.fixed).toBe(1);
      expect(result.fix_checks).toBe(1);
      await stage(dir, state, oldSha, newSha, provider, runner);
      expect(events.runnerCalls).toBe(1);
      expect(events.replies).toHaveLength(1);
      expect(events.resolved).toHaveLength(1);
    } finally {
      state.close();
    }
  });
});

for (const text of ["one\ntwo\nTHREE\n", "inserted\none\ntwo\nthree\n"]) {
  test(`changed file verifies cleanly mapped anchor: ${JSON.stringify(text)}`, async () => {
    await repoWith("one\ntwo\nthree\n", text, "elsewhere", async (dir, oldSha, newSha) => {
      const state = await seeded(oldSha, [fp(1)]);
      const events = eventsFor([fp(1)]);
      try {
        const prepared = await prepareFixCheck({
          ...base(dir, state, oldSha, newSha),
          provider: events.provider as never,
          runner: runnerFor("unsure", 2, events),
          shouldApplyEffects: false,
        });
        expect(prepared.candidates).toHaveLength(1);
        expect(prepared.batches).toHaveLength(1);
        expect(events.runnerCalls).toBe(0);
        const baseline = open(state, fp(1));
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = await stage(
            dir,
            state,
            oldSha,
            newSha,
            events.provider,
            runnerFor("unsure", 2, events),
          );
          expect(result.fix_checks).toBe(1);
          expect(result.unsure).toBe(1);
          expect(open(state, fp(1))).toEqual(baseline);
        }
        expect(events.runnerCalls).toBe(2);
        expect(events.replies).toEqual([]);
        expect(events.resolved).toEqual([]);
      } finally {
        state.close();
      }
    });
  });
}

test("fresh recovers advanced blob baseline without weakening eligibility guards", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const blob = await run(dir, ["rev-parse", `${newSha}:a.ts`]);
    state.updateFixCheckLocation({
      repo,
      pr: 1,
      fingerprint: fp(1),
      current_path: "a.ts",
      current_line: 2,
      current_sha: newSha,
      current_blob: blob,
    });
    const options = {
      ...base(dir, state, oldSha, newSha),
      provider: events.provider as never,
      runner: runnerFor("unsure", 2, events),
      shouldApplyEffects: false,
      currentHeadBlobs: new Map([["a.ts", blob]]),
    };
    const thread = events.threads[0];
    const comment = thread?.comments[0];
    if (!thread || !comment) throw Error("missing fixture thread");
    try {
      expect((await prepareFixCheck(options)).batches).toHaveLength(0);
      const fresh = await prepareFixCheck({ ...options, fresh: true });
      expect(fresh.batches).toHaveLength(1);
      expect(fresh.candidates[0]?.old_excerpt).toBe(fresh.candidates[0]?.new_excerpt);
      const recovered = await executePreparedFixCheck({ ...options, fresh: true }, fresh);
      expect(recovered.fix_checks).toBe(1);
      expect(recovered.unsure).toBe(1);
      expect(events.runnerCalls).toBe(1);
      expect((await prepareFixCheck({ ...options, fresh: true, verify: false })).batches).toHaveLength(0);
      thread.resolved = true;
      expect((await prepareFixCheck({ ...options, fresh: true })).batches).toHaveLength(0);
      thread.resolved = false;
      thread.comments.push({
        ...comment,
        id: "human",
        author: "owner",
        author_is_bot: false,
        body: "not a bug",
        created_at: "2026-01-02T00:00:00.000Z",
      });
      expect((await prepareFixCheck({ ...options, fresh: true })).batches).toHaveLength(0);
      expect(events.runnerCalls).toBe(1);
      expect(events.replies).toEqual([]);
      expect(events.resolved).toEqual([]);
    } finally {
      state.close();
    }
  });
});

for (const repair of [false, true]) {
  test(`fix-check fatal stops batches and effects, repair=${repair}`, async () => {
    await changedRepo(async (dir, oldSha, newSha) => {
      const state = await seeded(oldSha, [1, 2, 3, 4, 5, 6].map(fp));
      const events = eventsFor([1, 2, 3, 4, 5, 6].map(fp));
      const usage = { input: 7, cache_read: 3, cache_write: 0, output: 2, reasoning: 1, turns: 1 };
      const error = new RunFailure(
        "subscription stopped",
        { usage, steps: 1, billing: "subscription", endpoint: "sub" },
        undefined,
        "auth",
      );
      let caught: unknown;
      try {
        await runFixCheckStage({
          ...base(dir, state, oldSha, newSha),
          provider: events.provider as never,
          runner: runnerResponses(events, repair ? [runResult("bad", 3, 1, 2), error] : [error]),
          shouldApplyEffects: true,
        });
      } catch (cause) {
        caught = cause;
      }
      try {
        const partial = partialFixCheck(caught);
        expect(partial?.usage.input).toBe(7);
        expect(partial?.attempts).toBe(repair ? 2 : 1);
        expect(partial?.attempt_costs).toHaveLength(repair ? 2 : 1);
        expect(partial?.attempt_costs?.at(-1)).toMatchObject({
          billing: "subscription",
          endpoint: "sub",
          usage_complete: false,
        });
        expect(partial?.task_counts).toMatchObject({ planned: 2, completed: 1, failed: 1 });
        expect(events.runnerCalls).toBe(repair ? 2 : 1);
        expect(events.replies).toEqual([]);
        expect(events.resolved).toEqual([]);
      } finally {
        state.close();
      }
    });
  });
}

for (const repair of [false, true])
  test(`fix-check actual billing survives successful repair=${repair}`, async () => {
    await changedRepo(async (dir, oldSha, newSha) => {
      const state = await seeded(oldSha, [fp(1)]);
      const events = eventsFor([fp(1)]);
      const delegate = runnerFor("fixed", 2, events);
      let calls = 0;
      try {
        const result = await runFixCheckStage({
          ...base(dir, state, oldSha, newSha),
          provider: events.provider as never,
          shouldApplyEffects: false,
          runner: {
            ...delegate,
            run: async (options) => ({
              ...(repair && calls++ === 0 ? runResult("bad", 0, 0, 1) : await delegate.run(options)),
              billing: "subscription",
              endpoint: "sub",
              usageComplete: true,
            }),
          },
        });
        expect(result.attempt_costs).toHaveLength(repair ? 2 : 1);
        expect(result.attempt_costs?.every((attempt) => attempt.billing === "subscription")).toBe(true);
        expect(result.task_counts.successful).toBe(1);
      } finally {
        state.close();
      }
    });
  });

for (const opening of ["```json", "json"])
  test(`fix-check parses nested code fences in reasons without repair: ${opening}`, async () => {
    await changedRepo(async (dir, oldSha, newSha) => {
      const state = await seeded(oldSha, [fp(1)]);
      const events = eventsFor([fp(1)]);
      const delegate = runnerFor("fixed", 2, events);
      const reason = "Changed code: ```ts\nfixed()\n```";
      try {
        const result = await runFixCheckStage({
          ...base(dir, state, oldSha, newSha),
          provider: events.provider as never,
          shouldApplyEffects: false,
          runner: {
            ...delegate,
            run: async (options) => {
              const response = await delegate.run(options);
              const values = JSON.parse(response.text);
              for (const value of values) value.reason = reason;
              return { ...response, text: [opening, JSON.stringify(values), "```"].join("\n") };
            },
          },
        });
        expect(result.attempts).toBe(1);
        expect(events.runnerCalls).toBe(1);
        expect(result.task_counts.successful).toBe(1);
        expect(result.outcomes[0]?.reason).toBe(reason);
      } finally {
        state.close();
      }
    });
  });

test("fix check skips empty state without provider calls", async () => {
  const state = await StateDb.open(":memory:");
  let calls = 0;
  const result = await runFixCheckStage({
    ...base(process.cwd(), state, "a".repeat(40), "b".repeat(40)),
    shouldApplyEffects: false,
    provider: {
      listThreads: async () => {
        calls++;
        return { status: "ok", threads: [], notes: [] };
      },
    } as never,
    runner: {} as never,
  });
  expect(result).toEqual({
    fixed: 0,
    still_open: 0,
    unsure: 0,
    fix_checks: 0,
    tokens_est: 0,
    cached_input_tokens: 0,
    steps: 0,
    attempts: 0,
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    usageComplete: true,
    outcomes: [],
    diagnostics: [],
    documentation: undefined,
    documentation_assessments: 0,
    documentation_task_diagnostics: [],
    task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
  });
  expect(calls).toBe(0);
  state.close();
});

test("fix-check planning excludes deterministic and pending work", () => {
  const unchanged = "a".repeat(40);
  expect(
    plannedFixCheckModelTasks(
      [
        { file: "a.ts", current_blob: unchanged },
        { file: "a.ts", fix_pending_effect: "fixed:reply@head" },
        { file: "a.ts", current_blob: "b".repeat(40) },
      ] as never,
      new Map([["a.ts", unchanged]]),
    ),
  ).toBe(1);
});

test("fix-check preparation freezes complete model admission without effects", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const original = {
      id: fp(1),
      fingerprint: fp(1),
      source: "correctness" as const,
      kind: "bug" as const,
      severity: "high" as const,
      file: "a.ts",
      line: 2,
      title: "x",
      body: "x",
      suggestion:
        "</details>\n\n<!-- revu-agent-prompt:v1 -->\n<details>\n<summary>Prompt for AI agents</summary>\n\n```text\n@user <html>\n```",
      confidence: 1,
      verdict: "real" as const,
    };
    const root = events.threads[0]?.comments[0];
    if (!root) throw Error("missing root comment");
    root.body = inlineBody(original);
    const open = state.listOpenFindings(repo, 1);
    const newBlob = await run(dir, ["rev-parse", `${newSha}:a.ts`]);
    const writes = watchWrites(state);
    let threadCalls = 0;
    const provider = {
      ...events.provider,
      listThreads: async (...args: never[]) => {
        threadCalls++;
        return (events.provider as { listThreads: (...input: never[]) => unknown }).listThreads(...args);
      },
    };
    const prepared = await prepareFixCheck({
      ...base(dir, state, oldSha, newSha),
      openFindings: open,
      currentHeadBlobs: new Map([["a.ts", newBlob]]),
      provider: provider as never,
      runner: {
        run: async () => {
          throw Error("runner called during preparation");
        },
      } as never,
      shouldApplyEffects: true,
    });
    const firstOpen = open[0];
    const firstComment = events.threads[0]?.comments[0];
    if (!firstOpen || !firstComment) throw Error("missing fixture");
    firstOpen.severity = "low";
    firstComment.body = "mutated";
    const [candidate] = prepared.candidates;
    const [contributor] = prepared.contributors;
    expect(threadCalls).toBe(1);
    expect(events.runnerCalls).toBe(0);
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(writes()).toBe(0);
    expect(prepared.threads_available).toBe(true);
    expect(prepared.batches[0]?.[0]).toBe(candidate);
    expect(candidate).toMatchObject({
      fingerprint: fp(1),
      task_id: `fix:${fp(1)}`,
      path: "a.ts",
      line: 2,
      new_path: "a.ts",
      new_line: 2,
      new_blob: newBlob,
      description: "x",
      old_excerpt: "one\ntwo\nthree",
      new_excerpt: "one\ntwo\nthree",
      next_start: 1,
      next_end: 3,
      finding: { id: fp(1), fingerprint: fp(1), title: "x", body: "x" },
      state: { fingerprint: fp(1), severity: "high" },
      thread: { comments: [{ body: expect.stringContaining("<details>") }] },
    });
    expect(contributor).toMatchObject({
      task_id: `fix:${fp(1)}`,
      raw_id: fp(1),
      canonical_finding_id: fp(1),
      finding: candidate?.finding,
      canonical_finding: candidate?.finding,
    });
    expect(Object.isFrozen(prepared.candidates)).toBe(true);
    expect(Object.isFrozen(candidate?.finding)).toBe(true);
    expect(Object.isFrozen(candidate?.state)).toBe(true);
    expect(Object.isFrozen(prepared.threads[0]?.comments)).toBe(true);
    state.close();
  });
});

test("prepared execution keeps frozen admission and releases its lease on a live-thread skip", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    for (const live of ["human", "resolved"] as const) {
      const state = await seeded(oldSha, [fp(1)]);
      const events = eventsFor([fp(1)]);
      const original = (
        events.provider as { listThreads: (...args: never[]) => Promise<unknown> }
      ).listThreads.bind(events.provider);
      let threadCalls = 0;
      const provider = {
        ...events.provider,
        listThreads: async (...args: never[]) => {
          threadCalls++;
          if (threadCalls === 1) return original(...args);
          const threads = structuredClone(events.threads);
          const thread = threads[0];
          if (!thread) throw Error("missing fixture thread");
          if (live === "resolved") thread.resolved = true;
          else {
            const comment = thread.comments[0];
            if (!comment) throw Error("missing fixture comment");
            thread.comments.push({
              ...comment,
              id: "human",
              author: "matt",
              author_is_bot: false,
              body: "wait",
              created_at: "2026-01-01T00:00:01.000Z",
            });
          }
          return {
            status: "ok" as const,
            threads: [...threads, { ...thread, id: "extra", fingerprint: fp(2) }],
            notes: [],
          };
        },
      };
      const prepared = await prepareFixCheck({
        ...base(dir, state, oldSha, newSha),
        provider: provider as never,
        runner: runnerFor("fixed", 2, events),
        shouldApplyEffects: true,
        documentation: documentationFor(fp(1), "fixed", "because"),
      });
      const result = await executePreparedFixCheck(
        {
          ...base(dir, state, oldSha, newSha),
          provider: provider as never,
          runner: runnerFor("fixed", 2, events),
          shouldApplyEffects: true,
          documentation: documentationFor(fp(1), "fixed", "because"),
        },
        prepared,
      );
      expect(threadCalls).toBe(2);
      expect(events.runnerCalls).toBe(1);
      expect(result.outcomes).toEqual([expect.objectContaining({ fingerprint: fp(1), status: "skipped" })]);
      expect(state.claimFeedback({ repo, pr: 1, owner: `after-${live}` })).toBe(true);
      state.close();
    }
  });
});

test("fix-check abort snapshots completed batches", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [1, 2, 3, 4, 5, 6].map(fp));
    const events = eventsFor([1, 2, 3, 4, 5, 6].map(fp));
    const controller = new AbortController();
    const runner: Runner = {
      name: "abort-after-first",
      run: async (opts) => {
        controller.abort();
        return {
          ...runResult("bad", 7, 3, 2),
          text: JSON.stringify(
            [...new Set([...opts.prompt.matchAll(/\"id\": \"([^\"]+)\"/g)].map((x) => x[1]))].map((id) => ({
              id,
              status: "fixed",
              line: 2,
              reason: "because",
              reason_source: "repository",
              evidence_claims: [],
              documentation: [],
            })),
          ),
          usage: { input: 11, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
        };
      },
      check: async () => ({ ok: true, detail: "" }),
    };
    let error: unknown;
    try {
      await runFixCheckStage({
        ...base(dir, state, oldSha, newSha),
        provider: events.provider as never,
        runner,
        shouldApplyEffects: false,
        signal: controller.signal,
      });
    } catch (caught) {
      error = caught;
    }
    const partial = partialFixCheck(error);
    expect(partial).toMatchObject({
      fix_checks: 1,
      attempts: 1,
      tokens_est: 7,
      task_counts: { planned: 2, completed: 1, successful: 1, failed: 0 },
      usageComplete: true,
    });
    expect(partial?.outcomes).toHaveLength(5);
    expect(partial?.usage.input).toBe(11);
    state.close();
  });
});

test("fix-check abort before deferred effects preserves verifier work", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const controller = new AbortController();
    const runner = runnerFor("fixed", 2, events);
    const original = runner.run;
    runner.run = async (opts) => {
      const response = await original(opts);
      controller.abort();
      return {
        ...response,
        usage: { input: 9, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
      };
    };
    let error: unknown;
    try {
      await runFixCheckStage({
        ...base(dir, state, oldSha, newSha),
        provider: events.provider as never,
        runner,
        shouldApplyEffects: true,
        signal: controller.signal,
        documentation: documentationFor(fp(1), "fixed", "because"),
      });
    } catch (caught) {
      error = caught;
    }
    const partial = partialFixCheck(error);
    expect(partial).toMatchObject({
      fix_checks: 1,
      attempts: 1,
      task_counts: { completed: 1, successful: 1, failed: 0 },
    });
    expect(partial?.usage.input).toBe(9);
    expect(partial?.outcomes).toEqual([]);
    expect(events.replies).toEqual([]);
    expect(state.claimFeedback({ repo, pr: 1, owner: "after-abort" })).toBe(true);
    state.close();
  });
});

test("fix-check release failure preserves completed work", async () => {
  await deletedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const original = state.releaseFeedbackClaim.bind(state);
    (
      state as unknown as {
        releaseFeedbackClaim: (input: { repo: string; pr: number; owner: string }) => void;
      }
    ).releaseFeedbackClaim = (input) => {
      original(input);
      throw Error("release failed");
    };
    let error: unknown;
    try {
      await stage(dir, state, oldSha, newSha, events.provider, runnerFor());
    } catch (caught) {
      error = caught;
    }
    expect(partialFixCheck(error)).toMatchObject({ fixed: 1, task_counts: { planned: 0, completed: 0 } });
    expect(state.claimFeedback({ repo, pr: 1, owner: "after-release" })).toBe(true);
    state.close();
  });
});

test("fix-check leaves caller options unchanged", async () => {
  await deletedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const options: Parameters<typeof runFixCheckStage>[0] = {
      ...base(dir, state, oldSha, newSha),
      provider: events.provider as never,
      runner: runnerFor(),
      shouldApplyEffects: true,
    };
    await runFixCheckStage(options);
    expect(options.shouldApplyEffects).toBe(true);
    expect(options.effectOwner).toBeUndefined();
    state.close();
  });
});

test("fix-check primary failure wins over release failure", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const original = state.releaseFeedbackClaim.bind(state);
    (
      state as unknown as {
        releaseFeedbackClaim: (input: { repo: string; pr: number; owner: string }) => void;
      }
    ).releaseFeedbackClaim = (input) => {
      original(input);
      throw Error("release failed");
    };
    const primary = Error("primary failed");
    (events.provider as { reply: () => Promise<void> }).reply = async () => {
      throw primary;
    };
    let error: unknown;
    try {
      await stage(dir, state, oldSha, newSha, events.provider, runnerFor("fixed", 2, events));
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ message: "primary failed", cause: primary });
    expect(partialFixCheck(error)).toMatchObject({
      task_counts: { planned: 1, completed: 1, successful: 1 },
    });
    expect(state.claimFeedback({ repo, pr: 1, owner: "after-primary" })).toBe(true);
    state.close();
  });
});

test("fix-check preparation retains one missing-excerpt outcome", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    let threadCalls = 0;
    const prepared = await prepareFixCheck({
      ...base(dir, state, oldSha, newSha),
      provider: {
        listThreads: async (...args: never[]) => {
          threadCalls++;
          return (events.provider as { listThreads: (...input: never[]) => unknown }).listThreads(...args);
        },
      } as never,
      runner: {} as never,
      shouldApplyEffects: false,
    });
    expect(threadCalls).toBe(1);
    expect(prepared.candidates).toEqual([]);
    expect(prepared.deterministic_outcomes).toHaveLength(1);
    expect(prepared.deterministic_outcomes[0]).toMatchObject({
      state: { fingerprint: fp(1) },
      outcome: { fingerprint: fp(1), status: "unsure", reason: "original excerpts unavailable" },
    });
    state.close();
  });
});

test("whole-file deletion fixes once without a model call", async () => {
  await deletedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const result = await stage(dir, state, oldSha, newSha, events.provider, runnerFor());
    expect(result.fixed).toBe(1);
    expect(events.runnerCalls).toBe(0);
    expect(events.replies).toHaveLength(1);
    expect(events.resolved).toEqual(["t-1"]);
    expect(open(state, fp(1))?.outcome).toBe("fixed");
    state.close();
  });
});

test("fix check keeps fixed outcomes manual-safe across resolution capabilities", async () => {
  await deletedRepo(async (dir, oldSha, newSha) => {
    for (const viewerCanResolve of [false, true, undefined]) {
      const state = await seeded(oldSha, [fp(1)]);
      const events = eventsFor([fp(1)], false, viewerCanResolve);
      const result = await stage(dir, state, oldSha, newSha, events.provider, runnerFor());
      expect(events.replies).toEqual([
        `<!-- revu:ack -->\nFixed in ${newSha}: flagged code removed\nResolve manually if automatic resolution is unavailable or rejected.`,
      ]);
      expect(result.diagnostics).toEqual(viewerCanResolve === false ? ["acked, resolve manually: t-1"] : []);
      expect(events.resolved).toEqual(viewerCanResolve === false ? [] : ["t-1"]);
      expect(open(state, fp(1))).toMatchObject({ outcome: "fixed", fix_pending_effect: null });
      state.close();
    }
  });
});

test("fix check records permission-denied initial resolution without claiming resolution", async () => {
  await deletedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    (events.provider as { resolveThread: () => Promise<void> }).resolveThread = async () => {
      throw Error("HTTP 401");
    };
    const result = await stage(dir, state, oldSha, newSha, events.provider, runnerFor());
    expect(events.replies).toEqual([
      `<!-- revu:ack -->\nFixed in ${newSha}: flagged code removed\nResolve manually if automatic resolution is unavailable or rejected.`,
    ]);
    expect(events.resolved).toEqual([]);
    expect(result.diagnostics).toEqual(["acked, resolve manually: t-1"]);
    expect(open(state, fp(1))).toMatchObject({ outcome: "fixed", fix_pending_effect: null });
    state.close();
  });
});

test("fix check retains transient fixed resolution effects for retry without duplicate replies", async () => {
  await deletedRepo(async (dir, oldSha, newSha) => {
    for (const message of ["HTTP 403 rate limit", "HTTP 500"]) {
      const state = await seeded(oldSha, [fp(1)]);
      const events = eventsFor([fp(1)]);
      const provider = events.provider as { resolveThread: (_ref: unknown, id: string) => Promise<void> };
      provider.resolveThread = async () => {
        throw Error(message);
      };
      await expect(stage(dir, state, oldSha, newSha, events.provider, runnerFor())).rejects.toThrow(message);
      expect(open(state, fp(1))?.fix_pending_effect).toBe(`fixed:resolve@${newSha}`);
      provider.resolveThread = async (_ref, id) => {
        events.resolved.push(id);
      };
      const result = await stage(dir, state, oldSha, newSha, events.provider, runnerFor());
      expect(events.replies).toHaveLength(1);
      expect(events.resolved).toEqual(["t-1"]);
      expect(result.diagnostics).toEqual([]);
      expect(open(state, fp(1))).toMatchObject({ outcome: "fixed", fix_pending_effect: null });
      state.close();
    }
  });
});

test("fix check records permission-denied resumed resolution once", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:reply@${newSha}` });
    const events = eventsFor([fp(1)]);
    (events.provider as { resolveThread: () => Promise<void> }).resolveThread = async () => {
      throw Error("GraphQL FORBIDDEN");
    };
    const result = await stage(dir, state, oldSha, newSha, events.provider, runnerFor());
    expect(events.replies).toEqual([
      `<!-- revu:ack -->\nFixed in ${newSha}: resuming pending fixed effect\nResolve manually if automatic resolution is unavailable or rejected.`,
    ]);
    expect(events.resolved).toEqual([]);
    expect(result.diagnostics).toEqual(["acked, resolve manually: t-1"]);
    expect(open(state, fp(1))).toMatchObject({ outcome: "fixed", fix_pending_effect: null });
    state.close();
  });
});

test("resolved fixed reply recovery requires a trusted acknowledgement", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:reply@${newSha}` });
    const events = eventsFor([fp(1)]);
    const thread = events.threads[0];
    if (!thread) throw Error("missing fixture thread");
    thread.resolved = true;
    const writes = watchWrites(state);
    const result = await stage(dir, state, oldSha, newSha, events.provider, runnerFor("fixed", 2, events));
    expect(result.outcomes).toEqual([expect.objectContaining({ status: "skipped" })]);
    expect(events.runnerCalls).toBe(0);
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(writes()).toBe(0);
    expect(open(state, fp(1))).toMatchObject({
      outcome: "open",
      fix_pending_effect: `fixed:reply@${newSha}`,
    });
    state.close();
  });
});

test("fixed deletion retains outcome without creating a learning", async () => {
  await deletedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const retained: unknown[][] = [];
    let learningCalls = 0;
    const memory = {
      retainOutcome: async (...args: unknown[]) => retained.push(args),
      addLearning: async () => {
        learningCalls++;
      },
    } as unknown as MemoryProvider;
    await runFixCheckStage({
      ...base(dir, state, oldSha, newSha),
      provider: events.provider as never,
      runner: runnerFor(),
      shouldApplyEffects: true,
      memory,
    });
    expect(retained).toEqual([
      [
        repo,
        {
          id: fp(1),
          fingerprint: fp(1),
          source: "correctness",
          kind: "bug",
          severity: "high",
          file: "a.ts",
          line: 2,
          title: "x",
          body: "x",
          confidence: 1,
          verdict: "real",
        },
        "fixed",
      ],
    ]);
    expect(learningCalls).toBe(0);
    state.close();
  });
});

test("changed candidates batch in groups of five", async () => {
  for (const count of [5, 6]) {
    await changedRepo(async (dir, oldSha, newSha) => {
      const fingerprints = Array.from({ length: count }, (_, i) => fp(i + 1));
      const state = await seeded(oldSha, fingerprints);
      const events = eventsFor(fingerprints);
      await stage(dir, state, oldSha, newSha, events.provider, runnerFor("fixed", 2, events));
      expect(events.runnerCalls).toBe(count === 5 ? 1 : 2);
      state.close();
    });
  }
});

test("still-present reply is sticky across rechecks", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const runner = runnerFor("still_present", 2, events);
    await stage(dir, state, oldSha, newSha, events.provider, runner);
    await stage(dir, state, oldSha, newSha, events.provider, runner);
    expect(events.replies).toHaveLength(1);
    expect(open(state, fp(1))?.fix_notified).toBe(true);
    state.close();
  });
});

test("moved verdict immediately yields its dedup key", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const result = await stage(dir, state, oldSha, newSha, events.provider, runnerFor("moved", 2, events));
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(open(state, fp(1))).toMatchObject({
      outcome: "open",
      current_path: "a.ts",
      current_line: 2,
      current_sha: newSha,
    });
    expect(result.outcomes).toEqual([
      { fingerprint: fp(1), status: "moved", reason: "because", file: "a.ts", line: 2 },
    ]);
    const ruleByFingerprint = new Map([[fp(1), "rule:a"]]);
    const openByLocation = new Map<string, string>(
      result.outcomes.flatMap((outcome) => {
        if (!outcome.file || outcome.line === undefined || outcome.status === "fixed") return [];
        const ruleId = ruleByFingerprint.get(outcome.fingerprint);
        return [
          [`${outcome.file}\0${outcome.line}${ruleId ? `\0${ruleId}` : ""}`, outcome.fingerprint] as const,
        ];
      }),
    );
    expect(openByLocation.get(["a.ts", 2, "rule:a"].join("\0"))).toBe(fp(1));
    state.close();
  });
});

test("unsure is counted without provider or state effects", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const writes = watchWrites(state);
    const result = await stage(dir, state, oldSha, newSha, events.provider, runnerFor("unsure", 2, events));
    expect(result).toMatchObject({ unsure: 1, still_open: 0 });
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(writes()).toBe(0);
    expect(open(state, fp(1))).toMatchObject({ outcome: "open", current_line: null });
    state.close();
  });
});

test("failed model batch stays untouched and differs from unsure", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const writes = watchWrites(state);
    const failed: Runner = {
      name: "failed",
      run: async () => {
        events.runnerCalls++;
        throw Error("runner down");
      },
      check: async () => ({ ok: true, detail: "" }),
    };
    const result = await stage(dir, state, oldSha, newSha, events.provider, failed);
    expect(result.outcomes).toEqual([
      {
        fingerprint: fp(1),
        status: "skipped",
        reason: "model call failed or returned invalid output",
        file: "a.ts",
        line: 2,
      },
    ]);
    expect(result).toMatchObject({ unsure: 0, still_open: 1 });
    expect(events.replies).toEqual([]);
    expect(writes()).toBe(0);
    expect(open(state, fp(1))).toMatchObject({ outcome: "open", current_line: null });
    state.close();
  });
});

test("non-posting changed run verifies but makes no effects", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const writes = watchWrites(state);
    const result = await stage(
      dir,
      state,
      oldSha,
      newSha,
      events.provider,
      runnerFor("fixed", 2, events),
      false,
    );
    expect(result.fixed).toBe(1);
    expect(events.runnerCalls).toBe(1);
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(writes()).toBe(0);
    expect(open(state, fp(1))).toMatchObject({ outcome: "open", current_line: null });
    state.close();
  });
});

test("watchWrites preserves StateDb method binding", async () => {
  const state = await seeded(fp(1), [fp(1)]);
  const writes = watchWrites(state);
  state.setFixNotified({ repo, pr: 1, fingerprint: fp(1) });
  expect(writes()).toBe(1);
  expect(open(state, fp(1))?.fix_notified).toBe(true);
  state.close();
});

test("unknown mapping in a real repository is unsure without a model call", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const result = await stage(dir, state, "missing", newSha, events.provider, runnerFor("fixed", 2, events));
    expect(result.fixed).toBe(0);
    expect(result.outcomes).toEqual([
      { fingerprint: fp(1), status: "unsure", reason: "diff mapping unavailable", file: "a.ts", line: 2 },
    ]);
    expect(events.runnerCalls).toBe(0);
    expect(open(state, fp(1))?.outcome).toBe("open");
    state.close();
  });
});

test("pending fixed reply recovers despite unavailable mapping", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:reply@${newSha}` });
    const events = eventsFor([fp(1)]);
    const result = await stage(dir, state, "missing", newSha, events.provider, runnerFor("fixed", 2, events));
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]).toMatchObject({ fingerprint: fp(1), status: "fixed" });
    expect(events.runnerCalls).toBe(0);
    expect(events.replies).toHaveLength(1);
    expect(events.resolved).toEqual(["t-1"]);
    expect(open(state, fp(1))).toMatchObject({ outcome: "fixed", fix_pending_effect: null });
    state.close();
  });
});

test("resolved correlated thread skips without a model call", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)], true);
    const result = await stage(dir, state, oldSha, newSha, events.provider, runnerFor("fixed", 2, events));
    expect(result.outcomes).toEqual([
      { fingerprint: fp(1), status: "skipped", reason: "thread already resolved", file: "a.ts", line: 2 },
    ]);
    expect(events.runnerCalls).toBe(0);
    state.close();
  });
});

test("invalid still-present line falls back to mapped location", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    await stage(dir, state, oldSha, newSha, events.provider, runnerFor("still_present", 999, events));
    expect(open(state, fp(1))).toMatchObject({ current_path: "a.ts", current_line: 2, current_sha: newSha });
    state.close();
  });
});

test("re-review unchanged finding stays open without side effects or duplicate plan entries", async () => {
  await repoWith("one\ntwo\nthree\n", "one\ntwo\nthree\nfour\n", "unrelated", async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const result = await stage(dir, state, oldSha, oldSha, events.provider, runnerFor("fixed", 2, events));
    expect(result.outcomes).toEqual([{ fingerprint: fp(1), status: "unchanged", file: "a.ts", line: 2 }]);
    expect(events.runnerCalls).toBe(0);
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(open(state, fp(1))?.outcome).toBe("open");
    state.close();
  });
});

test("held feedback lease blocks fix-check effect then permits retry", async () => {
  await deletedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    expect(state.claimFeedback({ repo, pr: 1, owner: "someone-else" })).toBe(true);
    const blocked = await stage(dir, state, oldSha, newSha, events.provider, runnerFor());
    expect(blocked.outcomes).toEqual([
      { fingerprint: fp(1), status: "fixed", reason: "flagged code removed", file: "a.ts" },
    ]);
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(open(state, fp(1))?.outcome).toBe("open");
    state.releaseFeedbackClaim({ repo, pr: 1, owner: "someone-else" });
    const applied = await stage(dir, state, oldSha, newSha, events.provider, runnerFor());
    expect(applied.fixed).toBe(1);
    expect(events.replies).toHaveLength(1);
    expect(events.resolved).toEqual(["t-1"]);
    expect(open(state, fp(1))?.outcome).toBe("fixed");
    state.close();
  });
});

test("pending fixed reply resumes resolution and outcome without duplicate reply or model call", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:reply@${newSha}` });
    const events = eventsFor([fp(1)]);
    const thread = events.threads[0];
    if (!thread) throw Error("missing test thread");
    thread.comments.push({
      id: "ack",
      author: "revu",
      author_is_bot: true,
      body: "<!-- revu:ack -->\nFixed in prior run",
      created_at: "2026-01-01T00:00:01.000Z",
      path: "a.ts",
      original_line: 2,
      original_commit_id: "old",
    });
    const result = await stage(dir, state, oldSha, newSha, events.provider, runnerFor("fixed", 2, events));
    expect(events.runnerCalls).toBe(0);
    expect(result.outcomes).toMatchObject([{ fingerprint: fp(1), status: "fixed", file: "a.ts", line: 2 }]);
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual(["t-1"]);
    expect(open(state, fp(1))).toMatchObject({ outcome: "fixed", fix_pending_effect: null });
    state.close();
  });
});

test("pending fixed resolve reconciles an already-resolved live thread", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:resolve@${newSha}` });
    const events = eventsFor([fp(1)], true);
    const retained: unknown[][] = [];
    const memory = {
      retainOutcome: async (...args: unknown[]) => retained.push(args),
    } as unknown as MemoryProvider;
    const result = await runFixCheckStage({
      ...base(dir, state, oldSha, newSha),
      provider: events.provider as never,
      runner: runnerFor("fixed", 2, events),
      shouldApplyEffects: true,
      memory,
      documentation: documentationFor(fp(1), "fixed", "because"),
    });
    expect(result.outcomes).toMatchObject([{ fingerprint: fp(1), status: "fixed", file: "a.ts", line: 2 }]);
    expect(events.runnerCalls).toBe(0);
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(retained).toHaveLength(1);
    expect(open(state, fp(1))).toMatchObject({ outcome: "fixed", fix_pending_effect: null });
    state.close();
  });
});

test("pending fixed reply reconciles an already-resolved acknowledged thread", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:reply@${newSha}` });
    const events = eventsFor([fp(1)], true);
    const thread = events.threads[0];
    if (!thread) throw Error("missing test thread");
    thread.comments.push({
      id: "ack",
      author: "revu",
      author_is_bot: true,
      body: "<!-- revu:ack -->\nFixed in prior run",
      created_at: "2026-01-01T00:00:01.000Z",
      path: "a.ts",
      original_line: 2,
      original_commit_id: "old",
    });
    const result = await stage(dir, state, oldSha, newSha, events.provider, runnerFor("fixed", 2, events));
    expect(result.outcomes).toMatchObject([{ fingerprint: fp(1), status: "fixed" }]);
    expect(events.runnerCalls).toBe(0);
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(open(state, fp(1))).toMatchObject({ outcome: "fixed", fix_pending_effect: null });
    state.close();
  });
});

test("pending still-present reply marks notified without duplicate reply or model call", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `still_present:reply@${newSha}` });
    const events = eventsFor([fp(1)]);
    const thread = events.threads[0];
    if (!thread) throw Error("missing test thread");
    thread.comments.push({
      id: "still-present",
      author: "revu",
      author_is_bot: true,
      body: `<!-- revu:still-present:${fp(1)} -->`,
      created_at: "2026-01-01T00:00:01.000Z",
      path: "a.ts",
      original_line: 2,
      original_commit_id: "old",
    });
    await stage(dir, state, oldSha, newSha, events.provider, runnerFor("fixed", 2, events));
    expect(events.runnerCalls).toBe(0);
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(open(state, fp(1))).toMatchObject({
      outcome: "open",
      fix_notified: true,
      fix_pending_effect: null,
    });
    state.close();
  });
});

test("trusted still-present recovery preserves concurrently replaced pending state", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `still_present:reply@${newSha}` });
    const events = eventsFor([fp(1)]);
    const thread = events.threads[0];
    if (!thread) throw Error("missing test thread");
    thread.comments.push({
      id: "still-present",
      author: "revu",
      author_is_bot: true,
      body: `<!-- revu:still-present:${fp(1)} -->`,
      created_at: "2026-01-01T00:00:01.000Z",
      path: "a.ts",
      original_line: 2,
      original_commit_id: "old",
    });
    const options = {
      ...base(dir, state, oldSha, newSha),
      provider: events.provider as never,
      runner: runnerFor("fixed", 2, events),
      shouldApplyEffects: true,
    };
    const prepared = await prepareFixCheck(options);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:reply@${newSha}` });
    const writes = watchWrites(state);
    const result = await executePreparedFixCheck(options, prepared);
    expect(result.outcomes).toEqual([expect.objectContaining({ status: "skipped" })]);
    expect(events.runnerCalls).toBe(0);
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(writes()).toBe(0);
    expect(open(state, fp(1))).toMatchObject({
      fix_notified: false,
      fix_pending_effect: `fixed:reply@${newSha}`,
    });
    state.close();
  });
});

test("fix-check thread listing failure skips without effects or accounting", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:reply@${newSha}` });
    const events = eventsFor([fp(1)]);
    const provider = { listThreads: async () => Promise.reject(Error("threads failed")) };
    const result = await stage(dir, state, oldSha, newSha, provider, runnerFor("fixed", 2, events));
    expect(result).toMatchObject({
      still_open: 1,
      fix_checks: 0,
      attempts: 0,
      usageComplete: true,
      diagnostics: ["fix-check preparation failed: thread listing unavailable"],
      outcomes: [{ fingerprint: fp(1), status: "skipped", reason: "thread status unavailable" }],
      task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
    });
    expect(result.usage).toEqual({
      input: 0,
      cache_read: 0,
      cache_write: 0,
      output: 0,
      reasoning: 0,
      turns: 0,
    });
    expect(events.runnerCalls).toBe(0);
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(open(state, fp(1))?.fix_pending_effect).toBe(`fixed:reply@${newSha}`);
    expect(state.claimFeedback({ repo, pr: 1, owner: "after-error" })).toBe(true);
    state.close();
  });
});

test("fix-check preparation propagates cancellation around thread listing", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    for (const listing of [
      (controller: AbortController) => async () => {
        controller.abort();
        throw Error("threads failed");
      },
      (controller: AbortController) => async () => {
        controller.abort();
        return { status: "ok" as const, threads: [], notes: [] };
      },
    ]) {
      const state = await seeded(oldSha, [fp(1)]);
      const controller = new AbortController();
      await expect(
        prepareFixCheck({
          ...base(dir, state, oldSha, newSha),
          provider: { listThreads: listing(controller) } as never,
          runner: {} as never,
          shouldApplyEffects: false,
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      state.close();
    }
    const state = await seeded(oldSha, [fp(1)]);
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    await expect(
      prepareFixCheck({
        ...base(dir, state, oldSha, newSha),
        provider: {
          listThreads: async () => {
            calls++;
            return { status: "ok" as const, threads: [], notes: [] };
          },
        } as never,
        runner: {} as never,
        shouldApplyEffects: false,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(0);
    await expect(
      prepareFixCheck({
        ...base(dir, state, oldSha, newSha),
        provider: {
          listThreads: async () => Promise.reject(Object.assign(Error("abort"), { name: "AbortError" })),
        } as never,
        runner: {} as never,
        shouldApplyEffects: false,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    state.close();
  });
});

test("locate skips bookkeeping when the feedback lease cannot renew", async () => {
  await repoWith("one\ntwo\nthree\n", "one\ntwo\nthree\nfour\n", "unrelated", async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const target = state as unknown as { renewFeedbackClaim: () => boolean };
    target.renewFeedbackClaim = () => false;
    await stage(dir, state, oldSha, newSha, eventsFor([fp(1)]).provider, runnerFor());
    expect(open(state, fp(1))?.current_line).toBeNull();
    state.close();
  });
});

test("pending effects wait for a newer human reply", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:resolve@${newSha}` });
    const events = eventsFor([fp(1)]);
    events.threads[0]?.comments.push({
      id: "human",
      author: "matt",
      author_is_bot: false,
      body: "please wait",
      created_at: "2026-01-01T00:00:01.000Z",
      path: "a.ts",
      original_line: 2,
      original_commit_id: "old",
    });
    const result = await stage(dir, state, oldSha, newSha, events.provider, runnerFor("fixed", 2, events));
    expect(result.outcomes[0]?.reason).toBe("human reply pending feedback sync");
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(events.runnerCalls).toBe(0);
    expect(open(state, fp(1))?.fix_pending_effect).toBe(`fixed:resolve@${newSha}`);
    state.close();
  });
});

test("stale pending effects clear before the next invocation verifies", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:reply@${oldSha}` });
    const events = eventsFor([fp(1)]);
    const cleared = await stage(dir, state, oldSha, newSha, events.provider, runnerFor("fixed", 2, events));
    expect(cleared.outcomes).toMatchObject([
      { fingerprint: fp(1), status: "skipped", reason: "stale pending effect; verification deferred" },
    ]);
    expect(events.runnerCalls).toBe(0);
    expect(events.replies).toEqual([]);
    expect(open(state, fp(1))?.fix_pending_effect).toBeNull();
    await stage(dir, state, oldSha, newSha, events.provider, runnerFor("fixed", 2, events));
    expect(events.runnerCalls).toBe(1);
    state.close();
  });
});

test("pending recovery does not replay a replaced effect", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:reply@${newSha}` });
    const events = eventsFor([fp(1)]);
    const prepared = await prepareFixCheck({
      ...base(dir, state, oldSha, newSha),
      provider: events.provider as never,
      runner: runnerFor("fixed", 2, events),
      shouldApplyEffects: true,
    });
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:resolve@${newSha}` });
    await executePreparedFixCheck(
      {
        ...base(dir, state, oldSha, newSha),
        provider: events.provider as never,
        runner: runnerFor("fixed", 2, events),
        shouldApplyEffects: true,
      },
      prepared,
    );
    expect(events.runnerCalls).toBe(0);
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(open(state, fp(1))?.fix_pending_effect).toBe(`fixed:resolve@${newSha}`);
    state.close();
  });
});

test("pending recovery refuses execution after SHA reclassification", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    for (const [effect, executeSha] of [
      [`fixed:reply@${newSha}`, "d".repeat(40)],
      [`fixed:reply@${oldSha}`, oldSha],
    ] as const) {
      const state = await seeded(oldSha, [fp(1)]);
      state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect });
      const events = eventsFor([fp(1)]);
      const prepared = await prepareFixCheck({
        ...base(dir, state, oldSha, newSha),
        provider: events.provider as never,
        runner: runnerFor("fixed", 2, events),
        shouldApplyEffects: true,
      });
      await executePreparedFixCheck(
        {
          ...base(dir, state, oldSha, executeSha),
          provider: events.provider as never,
          runner: runnerFor("fixed", 2, events),
          shouldApplyEffects: true,
        },
        prepared,
      );
      expect(events.runnerCalls).toBe(0);
      expect(events.replies).toEqual([]);
      expect(events.resolved).toEqual([]);
      expect(open(state, fp(1))?.fix_pending_effect).toBe(effect);
      state.close();
    }
  });
});

test("fix-check verification usage accounts for success and failures", async () => {
  const cases = [
    {
      responses: [runResult(fp(1), 3, 1, 2, 1)],
      expected: {
        tokens_est: 3,
        cached_input_tokens: 1,
        steps: 2,
        attempts: 1,
        cost_reported: 1,
        task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
      },
    },
    {
      responses: [runResult("bad", 3, 1, 2, 1), runResult(fp(1), 5, 4, 6, 2)],
      expected: {
        tokens_est: 8,
        cached_input_tokens: 5,
        steps: 8,
        attempts: 2,
        cost_reported: 3,
        task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
      },
    },
    {
      responses: [Error("first")],
      expected: {
        tokens_est: 0,
        cached_input_tokens: 0,
        steps: 0,
        attempts: 1,
        task_counts: { planned: 1, completed: 1, successful: 0, failed: 1 },
      },
    },
    {
      responses: [
        runResult("bad", 3, 1, 2, 3),
        new RunFailure("second", {
          usage: { input: 7, cache_read: 4, cache_write: 2, output: 5, reasoning: 1, turns: 1 },
          cached_input_tokens: 4,
          steps: 9,
          cost_reported: 4,
        }),
      ],
      expected: {
        tokens_est: 3,
        cached_input_tokens: 5,
        steps: 11,
        attempts: 2,
        usage: { input: 7, cache_read: 4, cache_write: 2, output: 5, reasoning: 1, turns: 1 },
        usageComplete: false,
        cost_reported: 7,
        task_counts: { planned: 1, completed: 1, successful: 0, failed: 1 },
      },
    },
    {
      responses: [runResult("bad", 3, 1, 2), runResult("bad", 3, 1, 2)],
      expected: { attempts: 2, task_counts: { planned: 1, completed: 1, successful: 0, failed: 1 } },
    },
  ];
  for (const testCase of cases) {
    await changedRepo(async (dir, oldSha, newSha) => {
      const state = await seeded(oldSha, [fp(1)]);
      const events = eventsFor([fp(1)]);
      const result = await stage(
        dir,
        state,
        oldSha,
        newSha,
        events.provider,
        runnerResponses(events, testCase.responses),
      );
      expect(result).toMatchObject(testCase.expected);
      state.close();
    });
  }
});

test("still-present resume marker does not collide with original finding and deduplicates later", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `still_present:reply@${newSha}` });
    await stage(dir, state, oldSha, newSha, events.provider, runnerFor("still_present", 2, events));
    expect(events.replies).toHaveLength(1);
    expect(events.replies[0]).toContain(`<!-- revu:still-present:${fp(1)} -->`);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `still_present:reply@${newSha}` });
    await stage(dir, state, oldSha, newSha, events.provider, runnerFor("still_present", 2, events));
    expect(events.replies).toHaveLength(1);
    state.close();
  });
});

test("effect boundary skips a human reply that arrives during verification", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const liveThreads = events.threads.map((thread) => ({
      ...thread,
      comments: [
        ...thread.comments,
        {
          id: "human",
          author: "matt",
          author_is_bot: false,
          body: "wait",
          created_at: "2026-01-01T00:00:01.000Z",
          path: "a.ts",
          original_line: 2,
          original_commit_id: "old",
        },
      ],
    }));
    let listCalls = 0;
    const provider = {
      ...(events.provider as Record<string, unknown>),
      listThreads: async () => ({
        status: "ok" as const,
        threads: ++listCalls === 1 ? events.threads : liveThreads,
        notes: [],
      }),
    };
    const result = await stage(dir, state, oldSha, newSha, provider, runnerFor("fixed", 2, events));
    expect(listCalls).toBe(2);
    expect(result.outcomes[0]?.status).toBe("skipped");
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(open(state, fp(1))?.outcome).toBe("open");
    state.close();
  });
});

test("effect boundary rejects a partial live-thread refetch", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    let listCalls = 0;
    const provider = {
      ...(events.provider as Record<string, unknown>),
      listThreads: async () => ({
        status: ++listCalls === 1 ? ("ok" as const) : ("partial" as const),
        threads: events.threads,
        notes: [],
      }),
    };
    const result = await stage(dir, state, oldSha, newSha, provider, runnerFor("fixed", 2, events));
    expect(result.outcomes[0]?.status).toBe("skipped");
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(open(state, fp(1))?.outcome).toBe("open");
    state.close();
  });
});

test("fresh fixed verdict rejects an already-resolved live thread", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    let listCalls = 0;
    const provider = {
      ...(events.provider as Record<string, unknown>),
      listThreads: async () => ({
        status: "ok" as const,
        threads:
          ++listCalls === 1
            ? events.threads
            : events.threads.map((thread) => ({ ...thread, resolved: true })),
        notes: [],
      }),
    };
    const result = await stage(dir, state, oldSha, newSha, provider, runnerFor("fixed", 2, events));
    expect(result.outcomes[0]?.status).toBe("skipped");
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(open(state, fp(1))?.outcome).toBe("open");
    state.close();
  });
});

test("effect boundary applies after a clean live-thread refetch", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    let listCalls = 0;
    const provider = {
      ...(events.provider as Record<string, unknown>),
      listThreads: async () => {
        listCalls++;
        return { status: "ok" as const, threads: events.threads, notes: [] };
      },
    };
    const result = await stage(dir, state, oldSha, newSha, provider, runnerFor("fixed", 2, events));
    expect(listCalls).toBe(2);
    expect(result.fixed).toBe(1);
    expect(events.replies).toHaveLength(1);
    expect(events.resolved).toEqual(["t-1"]);
    expect(open(state, fp(1))?.outcome).toBe("fixed");
    state.close();
  });
});

test("thread refresh occurs once per queued effect", async () => {
  for (const count of [1, 2, 10]) {
    await changedRepo(async (dir, oldSha, newSha) => {
      const fingerprints = Array.from({ length: count }, (_, index) => fp(index + 1));
      const state = await seeded(oldSha, fingerprints);
      const events = eventsFor(fingerprints);
      let listCalls = 0;
      const provider = {
        ...(events.provider as Record<string, unknown>),
        listThreads: async () => {
          listCalls++;
          return { status: "ok" as const, threads: events.threads, notes: [] };
        },
      };
      const result = await stage(dir, state, oldSha, newSha, provider, runnerFor("fixed", 2, events));
      expect(result.fixed).toBe(count);
      expect(listCalls).toBe(count + 1);
      state.close();
    });
  }
});

test("deferred deletion respects a human reply during changed verification", async () => {
  await repoWith("one\ntwo\nthree\n", "one\nTHREE\n", "mixed", async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1), fp(2)]);
    state.updateFixCheckLocation({
      repo,
      pr: 1,
      fingerprint: fp(2),
      current_path: "a.ts",
      current_line: 3,
      current_sha: oldSha,
    });
    const events = eventsFor([fp(1), fp(2)]);
    let listCalls = 0;
    const provider = {
      ...(events.provider as Record<string, unknown>),
      listThreads: async () => ({
        status: "ok" as const,
        threads:
          ++listCalls === 1
            ? events.threads
            : events.threads.map((thread) =>
                thread.fingerprint === fp(1)
                  ? {
                      ...thread,
                      comments: [
                        ...thread.comments,
                        {
                          ...thread.comments[0],
                          id: "human",
                          author: "matt",
                          author_is_bot: false,
                          body: "wait",
                          created_at: "2026-01-01T00:00:01.000Z",
                        },
                      ],
                    }
                  : thread,
              ),
        notes: [],
      }),
    };
    const result = await stage(dir, state, oldSha, newSha, provider, runnerFor("fixed", 2, events));
    expect(events.runnerCalls).toBe(1);
    expect(listCalls).toBe(3);
    expect(result.outcomes.find((outcome) => outcome.fingerprint === fp(1))?.status).toBe("skipped");
    expect(events.resolved).not.toContain("t-1");
    expect(open(state, fp(1))?.outcome).toBe("open");
    state.close();
  });
});

test("each queued effect revalidates its own live thread", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const fingerprints = Array.from({ length: 6 }, (_, index) => fp(index + 1));
    const state = await seeded(oldSha, fingerprints);
    const events = eventsFor(fingerprints);
    let listCalls = 0;
    const provider = {
      ...(events.provider as Record<string, unknown>),
      listThreads: async () => ({
        status: "ok" as const,
        threads:
          ++listCalls < 7
            ? events.threads
            : events.threads.map((thread) =>
                thread.fingerprint === fp(6)
                  ? {
                      ...thread,
                      comments: [
                        ...thread.comments,
                        {
                          ...thread.comments[0],
                          id: "human",
                          author: "matt",
                          author_is_bot: false,
                          body: "wait",
                          created_at: "2026-01-01T00:00:01.000Z",
                        },
                      ],
                    }
                  : thread,
              ),
        notes: [],
      }),
    };
    const result = await stage(dir, state, oldSha, newSha, provider, runnerFor("fixed", 2, events));
    expect(events.runnerCalls).toBe(2);
    expect(listCalls).toBe(7);
    expect(result.outcomes.find((outcome) => outcome.fingerprint === fp(1))?.status).toBe("fixed");
    expect(result.outcomes.find((outcome) => outcome.fingerprint === fp(6))?.status).toBe("skipped");
    expect(events.resolved).not.toContain("t-6");
    expect(open(state, fp(6))?.outcome).toBe("open");
    state.close();
  });
});

test("blob anchors bypass missing commits and refresh the observed blob", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const oldBlob = await run(dir, ["rev-parse", `${oldSha}:a.ts`]);
    const newBlob = await run(dir, ["rev-parse", `${newSha}:a.ts`]);
    const state = await seeded(oldSha, [fp(1)]);
    state.updateFixCheckLocation({
      repo,
      pr: 1,
      fingerprint: fp(1),
      current_path: "a.ts",
      current_line: 2,
      current_sha: oldSha,
      current_blob: oldBlob,
    });
    const events = eventsFor([fp(1)]);
    const missing = "f".repeat(40);
    const unchanged = await stage(
      dir,
      state,
      missing,
      newSha,
      events.provider,
      runnerFor("still_present", 2, events),
      true,
      new Map([["a.ts", oldBlob]]),
    );
    expect(unchanged.outcomes[0]?.status).toBe("unchanged");
    expect(events.runnerCalls).toBe(0);
    const changed = await stage(
      dir,
      state,
      missing,
      newSha,
      events.provider,
      runnerFor("still_present", 2, events),
      true,
      new Map([["a.ts", newBlob]]),
    );
    expect(changed.fix_checks).toBe(1);
    expect(events.runnerCalls).toBe(1);
    expect(open(state, fp(1))?.current_blob).toBe(newBlob);
    state.close();
  });
});

test("direct same-path effects retain the prepared current blob", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const oldBlob = await run(dir, ["rev-parse", `${oldSha}:a.ts`]);
    const newBlob = await run(dir, ["rev-parse", `${newSha}:a.ts`]);
    for (const status of ["still_present", "moved"] as const) {
      const state = await seeded(oldSha, [fp(1)]);
      state.updateFixCheckLocation({
        repo,
        pr: 1,
        fingerprint: fp(1),
        current_path: "a.ts",
        current_line: 2,
        current_sha: oldSha,
        current_blob: oldBlob,
      });
      const events = eventsFor([fp(1)]);
      await stage(dir, state, oldSha, newSha, events.provider, runnerFor(status, 2, events));
      expect(open(state, fp(1))?.current_blob).toBe(newBlob);
      state.close();
    }
  });
});

test("legacy anchors fall back to an unavailable commit as unsure", async () => {
  await changedRepo(async (dir, _oldSha, newSha) => {
    const state = await seeded("f".repeat(40), [fp(1)]);
    const events = eventsFor([fp(1)]);
    const result = await stage(
      dir,
      state,
      "f".repeat(40),
      newSha,
      events.provider,
      runnerFor("fixed", 2, events),
      true,
      new Map(),
    );
    expect(result.unsure).toBe(1);
    expect(events.runnerCalls).toBe(0);
    state.close();
  });
});

test("blob lookup covers a reverted persisted path absent from changed paths", async () => {
  await changedRepo(async (dir, oldSha, _newSha) => {
    const oldBlob = await run(dir, ["rev-parse", `${oldSha}:a.ts`]);
    await writeFile(join(dir, "a.ts"), "one\ntwo\nthree\n");
    const revertedSha = await commit(dir, "revert");
    const state = await seeded(oldSha, [fp(1)]);
    state.updateFixCheckLocation({
      repo,
      pr: 1,
      fingerprint: fp(1),
      current_path: "a.ts",
      current_line: 2,
      current_sha: oldSha,
      current_blob: oldBlob,
    });
    const events = eventsFor([fp(1)]);
    const result = await stage(
      dir,
      state,
      "f".repeat(40),
      revertedSha,
      events.provider,
      runnerFor("fixed", 2, events),
      true,
      new Map(),
    );
    expect(result.outcomes[0]?.status).toBe("unchanged");
    expect(events.runnerCalls).toBe(0);
    state.close();
  });
});

test("renamed fix-check locations do not retain the old-path blob", async () => {
  await renamedRepo(async (dir, oldSha, newSha) => {
    const newBlob = await run(dir, ["rev-parse", `${newSha}:b.ts`]);
    for (const status of ["still_present", "moved"] as const) {
      const state = await seeded(oldSha, [fp(1)]);
      const events = eventsFor([fp(1)]);
      await stage(
        dir,
        state,
        oldSha,
        newSha,
        events.provider,
        runnerFor(status, 2, events),
        true,
        new Map([["b.ts", newBlob]]),
      );
      expect(open(state, fp(1))).toMatchObject({ current_path: "b.ts", current_blob: null });
      state.close();
    }
  });
});

test("fix-check usage retains a later first-turn cache metric", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const fingerprints = Array.from({ length: 6 }, (_, index) => fp(index + 1));
    const state = await seeded(oldSha, fingerprints);
    const events = eventsFor(fingerprints);
    const runner: Runner = {
      name: "usage",
      run: async (opts) => {
        const ids = [...new Set([...opts.prompt.matchAll(/\"id\": \"([^\"]+)\"/g)].map((match) => match[1]))];
        events.runnerCalls++;
        return {
          text: JSON.stringify(
            ids.map((id) => ({
              id,
              status: "still_present",
              line: 2,
              reason: "because",
              reason_source: "repository",
              evidence_claims: [],
              documentation: [],
            })),
          ),
          tokens_est: 0,
          steps: 0,
          usage: {
            input: 0,
            cache_read: 0,
            cache_write: 0,
            output: 0,
            reasoning: 0,
            turns: 0,
            ...(events.runnerCalls === 2 ? { first_turn_cache_read: 7 } : {}),
          },
        };
      },
      check: async () => ({ ok: true, detail: "" }),
    };
    const result = await stage(dir, state, oldSha, newSha, events.provider, runner);
    expect(result.usage.first_turn_cache_read).toBe(7);
    state.close();
  });
});

test("fix-check rejects empty or unrelated documentation inventory per model conclusion", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    for (const documentation of [emptyDocumentation(), documentationFor(fp(2), "fixed", "because")]) {
      const state = await seeded(oldSha, [fp(1)]);
      const events = eventsFor([fp(1)]);
      const result = await runFixCheckStage({
        ...base(dir, state, oldSha, newSha),
        provider: events.provider as never,
        runner: runnerFor("fixed", 2, events),
        shouldApplyEffects: true,
        documentation,
      });
      expect(result.outcomes).toMatchObject([
        { status: "unsure", reason: "documentation qualification unavailable" },
      ]);
      expect(events.replies).toEqual([]);
      expect(events.resolved).toEqual([]);
      expect(open(state, fp(1))?.outcome).toBe("open");
      state.close();
    }
  });
});

test("fix-check accepts a fresh typed rationale receipt", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    const documentation = documentationFor(fp(1), "fixed", "external API claim");
    const [initial] = documentation.candidates;
    if (!initial) throw Error("missing documentation candidate");
    const priorReceipt = initial.receipt_digest;
    const result = await runFixCheckStage({
      ...base(dir, state, oldSha, newSha),
      provider: events.provider as never,
      runner: runnerFor("fixed", 2, events),
      shouldApplyEffects: true,
      documentation,
    });
    const updated = result.documentation?.candidates[0];
    const expected = {
      ...initial.finding,
      verifier_reason: "fixed: because",
      verdict: "real" as const,
    };
    expect(result.outcomes).toMatchObject([{ status: "fixed", reason: "because" }]);
    expect(updated?.receipt_digest).toBe(documentationReceiptDigest(expected));
    expect(updated?.receipt_digest).not.toBe(priorReceipt);
    expect(documentationReceiptDigest({ ...expected, verifier_reason: "fixed: changed rationale" })).not.toBe(
      updated?.receipt_digest,
    );
    state.close();
  });
});

test("fix-check qualifies model conclusions independently", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1), fp(2)]);
    const events = eventsFor([fp(1), fp(2)]);
    const documentation = documentationFor(fp(1), "fixed", "because");
    const [candidate] = documentation.candidates;
    if (!candidate) throw Error("missing documentation candidate");
    const assessment = {
      candidate_id: candidate.candidate_id,
      group_id: candidate.group_id,
      claims: [],
    };
    const runner: Runner = {
      name: "mixed",
      run: async (opts) => ({
        text: JSON.stringify(
          [...new Set([...opts.prompt.matchAll(/"id": "([^"]+)"/g)].map((match) => match[1]))].map((id) => ({
            id,
            status: "fixed",
            line: 2,
            reason: id === fp(1) ? "because" : "other reason",
            reason_source: "repository",
            evidence_claims: [],
            documentation: id === fp(1) ? [assessment] : [],
          })),
        ),
        tokens_est: 0,
        steps: 0,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      }),
      check: async () => ({ ok: true, detail: "" }),
    };
    const result = await runFixCheckStage({
      ...base(dir, state, oldSha, newSha),
      provider: events.provider as never,
      runner,
      shouldApplyEffects: true,
      documentation,
    });
    expect(result).toMatchObject({ fixed: 1, unsure: 1 });
    expect(events.replies).toHaveLength(1);
    expect(open(state, fp(2))?.outcome).toBe("open");

    const foreignState = await seeded(oldSha, [fp(1), fp(2)]);
    const foreignEvents = eventsFor([fp(1), fp(2)]);
    const foreign = await runFixCheckStage({
      ...base(dir, foreignState, oldSha, newSha),
      provider: foreignEvents.provider as never,
      runner: {
        ...runner,
        run: async (opts) => ({
          text: JSON.stringify(
            [...new Set([...opts.prompt.matchAll(/"id": "([^"]+)"/g)].map((match) => match[1]))].map(
              (id) => ({
                id,
                status: "fixed",
                line: 2,
                reason: "because",
                reason_source: "repository",
                evidence_claims: [],
                documentation: id === fp(1) ? [assessment] : [],
              }),
            ),
          ),
          tokens_est: 0,
          steps: 0,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        }),
      },
      shouldApplyEffects: false,
      documentation,
    });
    expect(foreign.outcomes).toEqual([
      expect.objectContaining({ fingerprint: fp(1), status: "fixed" }),
      expect.objectContaining({ fingerprint: fp(2), status: "unsure" }),
    ]);
    expect(foreignEvents.replies).toEqual([]);
    expect(foreignEvents.resolved).toEqual([]);
    expect(open(foreignState, fp(1))?.outcome).toBe("open");
    expect(open(foreignState, fp(2))?.outcome).toBe("open");
    foreignState.close();
    state.close();
  });
});

test("pending fixed reply resumes without acknowledgement or qualification", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:reply@${newSha}` });
    const events = eventsFor([fp(1)]);
    const resumed = await runFixCheckStage({
      ...base(dir, state, oldSha, newSha),
      provider: events.provider as never,
      runner: runnerFor("fixed", 2, events),
      shouldApplyEffects: true,
      documentation: emptyDocumentation(),
    });
    expect(resumed.fixed).toBe(1);
    expect(events.runnerCalls).toBe(0);
    expect(events.replies).toHaveLength(1);
    expect(events.resolved).toEqual(["t-1"]);
    expect(open(state, fp(1))).toMatchObject({ outcome: "fixed", fix_pending_effect: null });
    state.close();
  });
});

test("fix-check preserves completed effects and human decisions", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.updateFindingOutcome({ repo, pr: 1, fingerprint: fp(1), outcome: "rejected" });
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:resolve@${newSha}` });
    const events = eventsFor([fp(1)]);
    const writes = watchWrites(state);
    await runFixCheckStage({
      ...base(dir, state, oldSha, newSha),
      provider: events.provider as never,
      runner: runnerFor("fixed", 2, events),
      shouldApplyEffects: true,
      documentation: documentationFor(fp(1), "fixed", "resumed pending effect"),
    });
    expect(open(state, fp(1))?.outcome).toBe("rejected");
    expect(events.replies).toEqual([]);
    expect(events.resolved).toEqual([]);
    expect(writes()).toBe(0);
    state.close();
  });
});

test("fix-check verify=false performs zero provider, model, and effect calls", async () => {
  const state = await seeded("a".repeat(40), [fp(1)]);
  const writes = watchWrites(state);
  let providerCalls = 0;
  let modelCalls = 0;
  const result = await runFixCheckStage({
    ...base(process.cwd(), state, "a".repeat(40), "b".repeat(40)),
    shouldApplyEffects: true,
    verify: false,
    provider: {
      listThreads: async () => {
        providerCalls++;
        return { status: "ok", threads: [], notes: [] };
      },
    } as never,
    runner: {
      name: "never",
      run: async () => {
        modelCalls++;
        return runResult("bad", 0, 0, 0);
      },
      check: async () => ({ ok: true, detail: "" }),
    },
  });
  expect(result).toMatchObject({ fix_checks: 0, unsure: 1 });
  expect(providerCalls).toBe(0);
  expect(modelCalls).toBe(0);
  expect(writes()).toBe(0);
  state.close();
});

test("moved and still-present effects skip live human or resolved threads without writes", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    for (const [status, notified] of [
      ["moved", false],
      ["still_present", false],
      ["still_present", true],
    ] as const)
      for (const live of ["human", "resolved"] as const) {
        const state = await seeded(oldSha, [fp(1)]);
        if (notified) state.setFixNotified({ repo, pr: 1, fingerprint: fp(1) });
        const events = eventsFor([fp(1)]);
        let threadCalls = 0;
        const retained: unknown[][] = [];
        const provider = {
          ...events.provider,
          listThreads: async () => {
            threadCalls++;
            if (threadCalls === 1) return { status: "ok" as const, threads: events.threads, notes: [] };
            const threads = structuredClone(events.threads);
            const thread = threads[0];
            if (!thread) throw Error("missing fixture thread");
            if (live === "resolved") thread.resolved = true;
            else
              thread.comments.push({
                ...thread.comments[0],
                id: "human",
                author: "matt",
                author_is_bot: false,
                body: "wait",
                created_at: "2026-01-01T00:00:01.000Z",
                path: "a.ts",
                original_line: 2,
                original_commit_id: "old",
              });
            return { status: "ok" as const, threads, notes: [] };
          },
        };
        const writes = watchWrites(state);
        const result = await runFixCheckStage({
          ...base(dir, state, oldSha, newSha),
          provider: provider as never,
          runner: runnerFor(status, 2, events),
          shouldApplyEffects: true,
          memory: {
            retainOutcome: async (...args: unknown[]) => retained.push(args),
          } as unknown as MemoryProvider,
          documentation: documentationFor(fp(1), status, "because"),
        });
        expect(result.outcomes).toEqual([expect.objectContaining({ status: "skipped" })]);
        expect(writes()).toBe(0);
        expect(retained).toEqual([]);
        expect(events.replies).toEqual([]);
        state.close();
      }
  });
});

test("stale pending cleanup keeps pending state when a human reply arrives", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    state.setFixPendingEffect({ repo, pr: 1, fingerprint: fp(1), effect: `fixed:reply@${oldSha}` });
    const events = eventsFor([fp(1)]);
    let threadCalls = 0;
    const provider = {
      ...events.provider,
      listThreads: async () => {
        threadCalls++;
        if (threadCalls === 1) return { status: "ok" as const, threads: events.threads, notes: [] };
        const threads = structuredClone(events.threads);
        const thread = threads[0];
        if (!thread) throw Error("missing fixture thread");
        thread.comments.push({
          ...thread.comments[0],
          id: "human",
          author: "matt",
          author_is_bot: false,
          body: "wait",
          created_at: "2026-01-01T00:00:01.000Z",
          path: "a.ts",
          original_line: 2,
          original_commit_id: "old",
        });
        return { status: "ok" as const, threads, notes: [] };
      },
    };
    const writes = watchWrites(state);
    const result = await stage(dir, state, oldSha, newSha, provider, runnerFor("fixed", 2, events));
    expect(result.outcomes).toEqual([expect.objectContaining({ status: "skipped" })]);
    expect(open(state, fp(1))?.fix_pending_effect).toBe(`fixed:reply@${oldSha}`);
    expect(events.runnerCalls).toBe(0);
    expect(writes()).toBe(0);
    state.close();
  });
});

test("still-present relocate and notify refreshes its live thread once", async () => {
  await changedRepo(async (dir, oldSha, newSha) => {
    const state = await seeded(oldSha, [fp(1)]);
    const events = eventsFor([fp(1)]);
    let threadCalls = 0;
    const provider = {
      ...events.provider,
      listThreads: async () => {
        threadCalls++;
        return { status: "ok" as const, threads: events.threads, notes: [] };
      },
    };
    await stage(dir, state, oldSha, newSha, provider, runnerFor("still_present", 2, events));
    expect(threadCalls).toBe(2);
    expect(events.replies).toHaveLength(1);
    expect(open(state, fp(1))).toMatchObject({ current_line: 2, current_sha: newSha, fix_notified: true });
    state.close();
  });
});

function emptyDocumentation(): DocumentationInventoryResult {
  return {
    candidates: [],
    claims: [],
    evidence: [],
    links: [],
    assessments: [],
    conflicting_evidence_ids: [],
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    tokens_est: 0,
    usageComplete: true,
    task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
    http: { attempted: 0, deduped: 0, failures: 0, omitted: 0, unusable: 0 },
    complete: true,
    suppression_reasons: [],
  } as DocumentationInventoryResult;
}

function documentationFor(
  fingerprint: string,
  _status: "fixed" | "still_present" | "moved",
  _reason: string,
): DocumentationInventoryResult {
  const finding = {
    id: fingerprint,
    fingerprint,
    source: "correctness" as const,
    kind: "bug" as const,
    severity: "high" as const,
    file: "a.ts",
    line: 2,
    title: "x",
    body: "x",
    confidence: 1,
    verdict: "n/a" as const,
  };
  const candidate = {
    candidate_id: "documentation-1",
    group_id: inventoryGroupId(finding),
    digest: documentationCandidateDigest(finding),
    receipt_digest: documentationReceiptDigest(finding),
    canonical_finding_id: fingerprint,
    finding,
    occurrences: [{ task_id: "task", raw_id: fingerprint, finding }],
    task_ids: ["task"],
    kind: "repository_only" as const,
    claims: [],
    complete: true,
  };
  return { ...emptyDocumentation(), candidates: [candidate] } as DocumentationInventoryResult;
}

function base(repoPath: string, state: StateDb, oldSha: string, newSha: string) {
  return { repoPath, repo, prNumber: 1, oldSha, newSha, state, model: "m", ref };
}

async function stage(
  repoPath: string,
  state: StateDb,
  oldSha: string,
  newSha: string,
  provider: object,
  runner: Runner,
  shouldApplyEffects = true,
  currentHeadBlobs?: ReadonlyMap<string, string>,
) {
  const fixture = runner as Runner & { fixStatus?: "fixed" | "still_present" | "moved" | "unsure" };
  const documentation = fixture.fixStatus
    ? documentationForOpen(state, fixture.fixStatus, newSha)
    : undefined;
  return runFixCheckStage({
    ...base(repoPath, state, oldSha, newSha),
    provider: provider as never,
    runner,
    shouldApplyEffects,
    ...(currentHeadBlobs ? { currentHeadBlobs } : {}),
    ...(documentation ? { documentation } : {}),
  });
}

async function seeded(oldSha: string, fingerprints: string[]): Promise<StateDb> {
  const state = await StateDb.open(":memory:");
  state.startRun({ id: "run", repo, pr: 1, mode: "pr" });
  state.recordSuccessfulPost({
    repo,
    pr: 1,
    head_sha: oldSha,
    summary_comment_id: "summary",
    run_id: "run",
    findings: fingerprints.map((fingerprint, index) => ({
      finding: {
        id: fingerprint,
        source: "correctness",
        kind: "bug",
        severity: "high",
        file: "a.ts",
        line: 2,
        title: "x",
        body: "x",
        confidence: 1,
        verdict: "real",
        fingerprint,
      },
      comment_id: `c-${index + 1}`,
      thread_id: `t-${index + 1}`,
    })),
  });
  return state;
}

function eventsFor(fingerprints: string[], isResolved = false, viewerCanResolve?: boolean) {
  const events = { replies: [] as string[], resolved: [] as string[], runnerCalls: 0 };
  const threads = fingerprints.map((fingerprint, index) => ({
    id: `t-${index + 1}`,
    fingerprint,
    file: "a.ts",
    line: 2,
    resolved: isResolved,
    ...(viewerCanResolve === undefined ? {} : { viewer_can_resolve: viewerCanResolve }),
    comments: [
      {
        id: `c-${index + 1}`,
        author: "revu",
        author_is_bot: true,
        body: `x\n\n<!-- revu:${fingerprint} -->`,
        created_at: "2026-01-01T00:00:00.000Z",
        path: "a.ts",
        original_line: 2,
        original_commit_id: "old",
      },
    ],
  }));
  const result = { ...events, threads, provider: {} as object };
  result.provider = {
    listThreads: async () => ({ status: "ok" as const, threads, notes: [] }),
    reply: async (_ref: unknown, id: string, body: string) => {
      events.replies.push(body);
      threads
        .find((thread) => thread.id === id)
        ?.comments.push({
          id: `reply-${events.replies.length}`,
          author: "revu",
          author_is_bot: true,
          body,
          created_at: `2026-01-01T00:00:0${events.replies.length}.000Z`,
          path: "a.ts",
          original_line: 2,
          original_commit_id: "old",
        });
    },
    resolveThread: async (_ref: unknown, id: string) => {
      events.resolved.push(id);
    },
    originalRefExcerpt: async (
      _ref: unknown,
      input: { sha: string; path: string; original_line: number },
    ) => ({
      status: "ok" as const,
      path: input.path,
      sha: input.sha,
      original_line: input.original_line,
      start_line: 1,
      end_line: 3,
      text: "one\ntwo\nthree",
    }),
  };
  return result;
}

function runnerFor(
  status: "fixed" | "still_present" | "moved" | "unsure" = "fixed",
  line: number | null = 2,
  events: { runnerCalls: number } = { runnerCalls: 0 },
): Runner {
  return Object.assign(
    {
      name: "fake",
      run: async (opts: RunOptions) => {
        events.runnerCalls++;
        const ids = [...new Set([...opts.prompt.matchAll(/"id": "([^"]+)"/g)].map((match) => match[1]))];
        const inventory = opts.prompt.match(/## Documentation inventory\n([\s\S]*?)\n\nFor every/);
        let groups: Array<{
          candidate_id: string;
          group_id: string;
          canonical_finding_id: string;
          claims: unknown[];
        }> = [];
        if (inventory) {
          const inventoryJson = inventory[1];
          if (inventoryJson === undefined) throw Error("missing documentation inventory");
          groups = (
            JSON.parse(inventoryJson) as Array<{
              candidate_id: string;
              group_id: string;
              canonical_finding_id: string;
              claims: unknown[];
            }>
          ).map(({ candidate_id, group_id, canonical_finding_id, claims }) => ({
            candidate_id,
            group_id,
            canonical_finding_id,
            claims,
          }));
        }
        return {
          text: JSON.stringify(
            ids.map((id) => ({
              id,
              status,
              line,
              reason: "because",
              reason_source: "repository",
              evidence_claims: [],
              documentation: groups.filter((group) => group.canonical_finding_id === id),
            })),
          ),
          tokens_est: 0,
          steps: 0,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        };
      },
      check: async () => ({ ok: true, detail: "" }),
    },
    { fixStatus: status },
  );
}

function documentationForOpen(
  state: StateDb,
  status: "fixed" | "still_present" | "moved" | "unsure",
  _newSha: string,
): DocumentationInventoryResult {
  const open = state.listOpenFindings(repo, 1);
  if (!open.length) return emptyDocumentation();
  const candidates = open.map((finding) => {
    const [candidate] = documentationFor(
      finding.fingerprint,
      status === "unsure" ? "fixed" : status,
      "because",
    ).candidates;
    if (!candidate) throw Error("missing documentation candidate");
    return { ...candidate, candidate_id: `documentation-${finding.fingerprint}` };
  });
  return { ...emptyDocumentation(), candidates } as DocumentationInventoryResult;
}

function runResult(
  id: string,
  tokens_est: number,
  cached_input_tokens: number,
  steps: number,
  cost_reported?: number,
) {
  return {
    text:
      id === "bad"
        ? "bad"
        : JSON.stringify([
            {
              id,
              status: "fixed",
              line: 2,
              reason: "because",
              reason_source: "repository",
              evidence_claims: [],
              documentation: [],
            },
          ]),
    tokens_est,
    cached_input_tokens,
    steps,
    usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    ...(cost_reported === undefined ? {} : { cost_reported }),
  };
}

function runnerResponses(
  events: { runnerCalls: number },
  responses: (ReturnType<typeof runResult> | Error)[],
): Runner {
  return {
    name: "responses",
    run: async () => {
      const response = responses[events.runnerCalls++];
      if (!response) throw Error("missing response");
      if (response instanceof Error) throw response;
      return response;
    },
    check: async () => ({ ok: true, detail: "" }),
  };
}

function watchWrites(state: StateDb) {
  let calls = 0;
  const target = state as unknown as Record<string, (...args: never[]) => unknown>;
  for (const name of [
    "updateFixCheckLocation",
    "setFixNotified",
    "setFixPendingEffect",
    "updateFindingOutcomeIfEligible",
  ]) {
    const original = target[name]?.bind(state);
    target[name] = (...args) => {
      calls++;
      return original?.(...(args as never[]));
    };
  }
  return () => calls;
}

function open(state: StateDb, fingerprint: string) {
  return state.lookupFeedbackState({ repo, pr: 1, fingerprint });
}
function fp(n: number) {
  return n.toString(16).padStart(40, "0");
}

async function changedRepo(body: (dir: string, oldSha: string, newSha: string) => Promise<void>) {
  await repoWith("one\ntwo\nthree\n", "one\nTWO\nthree\n", "change", body);
}

async function renamedRepo(body: (dir: string, oldSha: string, newSha: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "revu-fixcheck-"));
  try {
    await init(dir);
    await writeFile(join(dir, "a.ts"), "one\ntwo\nthree\n");
    const oldSha = await commit(dir, "base");
    await run(dir, ["mv", "a.ts", "b.ts"]);
    await writeFile(join(dir, "b.ts"), "one\nTWO\nthree\n");
    await body(dir, oldSha, await commit(dir, "rename"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function deletedRepo(body: (dir: string, oldSha: string, newSha: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "revu-fixcheck-"));
  try {
    await init(dir);
    await writeFile(join(dir, "a.ts"), "one\ntwo\nthree\n");
    const oldSha = await commit(dir, "base");
    await run(dir, ["rm", "a.ts"]);
    const newSha = await commit(dir, "delete");
    await body(dir, oldSha, newSha);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function repoWith(
  oldText: string,
  newText: string,
  message: string,
  body: (dir: string, oldSha: string, newSha: string) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "revu-fixcheck-"));
  try {
    await init(dir);
    await writeFile(join(dir, "a.ts"), oldText);
    const oldSha = await commit(dir, "base");
    await writeFile(join(dir, "a.ts"), newText);
    const newSha = await commit(dir, message);
    await body(dir, oldSha, newSha);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function init(dir: string) {
  await run(dir, ["init", "-b", "main"]);
  await run(dir, ["config", "user.email", "revu@example.com"]);
  await run(dir, ["config", "user.name", "revu"]);
}

async function commit(repoPath: string, message: string): Promise<string> {
  await run(repoPath, ["add", "-A"]);
  await run(repoPath, ["commit", "-m", message]);
  return run(repoPath, ["rev-parse", "HEAD"]);
}

async function run(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trim();
}
