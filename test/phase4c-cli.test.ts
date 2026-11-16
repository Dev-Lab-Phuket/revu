import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { runFeedbackCommand } from "../src/cli/feedback.ts";
import {
  __promotionTestHooks,
  applyLearningPromotion,
  assessLearningConflicts,
  listLearningsCommand,
  previewLearningPromotion,
  promoteLearningCommand,
  removeLearningCommand,
} from "../src/cli/learnings.ts";
import { runPrReview } from "../src/cli/pr.ts";
import { ConfigSchema, loadConfig } from "../src/config.ts";
import type { FeedbackResult } from "../src/feedback/run.ts";
import { LearningStore, __learningTestHooks, learningRecordHash } from "../src/memory/learnings.ts";
import { matchRules } from "../src/rules/coderabbit.ts";
import type { RunOptions, RunResult } from "../src/runner/runner.ts";
import { StateDb, findingFingerprint } from "../src/state/db.ts";
import type { Finding, Learning, RiskReport } from "../src/types.ts";
import type { PrInfo, PrRef, ReviewPostOptions, VcsProvider } from "../src/vcs/provider.ts";

const config = ConfigSchema.parse({ hindsight: { enabled: false }, review: { reviewers: ["correctness"] } });

test("feedback invalid custom bank disables memory and does not call HTTP", async () => {
  const repo = await repoWithChange();
  const seen: unknown[] = [];
  try {
    const out: string[] = [];
    const state = await StateDb.open(":memory:");
    const result = await runFeedbackCommand({
      repo,
      pr: 7,
      config: ConfigSchema.parse({ hindsight: { bank_template: "opencode::{repo}" } }),
      provider: new FakeVcs(repo),
      state,
      runner: new FakeRunner([]),
      store: fakeStore() as never,
      stdout: (s) => out.push(s),
      runFeedback: async (input) => {
        seen.push(input.memory);
        return feedbackResult();
      },
    });
    expect(result.exitCode).toBe(0);
    expect(seen[0]).toHaveProperty("retainOutcome");
    state.close();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("feedback canonicalizes repo config path and infers current branch PR", async () => {
  const repo = await repoWithChange();
  try {
    const cfg = ConfigSchema.parse({
      hindsight: { enabled: false },
      repos: [{ path: repo, learnings: "repo", teachers: ["teacher"] }],
    });
    const seen: unknown[] = [];
    const provider = new FakeVcs(repo);
    provider.currentPr = 12;
    const state = await StateDb.open(":memory:");
    await runFeedbackCommand({
      repo,
      config: cfg,
      provider,
      state,
      runner: new FakeRunner([]),
      stdout: () => {},
      runFeedback: async (input) => {
        seen.push(input.pr, input.repoConfig?.teachers, input.store, input.memory, input.expectedBotLogin);
        return feedbackResult();
      },
    });
    expect(provider.currentPrCalls).toEqual([await realpath(repo)]);
    expect(seen[0]).toBe(12);
    expect(seen[1]).toEqual(["teacher"]);
    expect(String((seen[2] as { path?: string }).path)).toContain(".revu/learnings.yaml");
    expect(seen[3]).toHaveProperty("retainOutcome");
    expect(seen[4]).toBeUndefined();
    state.close();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("feedback command forwards classifier model overrides without mutating config", async () => {
  const repo = await repoWithChange();
  try {
    const cfg = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { classifier: "openai/default" },
    });
    const before = JSON.stringify(cfg);
    const seen: unknown[] = [];
    const state = await StateDb.open(":memory:");
    await runFeedbackCommand({
      repo,
      pr: 7,
      config: cfg,
      provider: new FakeVcs(repo),
      state,
      runner: new FakeRunner([]),
      store: fakeStore() as never,
      modelOverrides: { classifier: "anthropic/claude-override" },
      runFeedback: async (input) => {
        seen.push(input.modelOverrides, input.classifierModel);
        return feedbackResult();
      },
    });
    expect(seen).toEqual([{ classifier: "anthropic/claude-override" }, undefined]);
    seen.length = 0;
    await runFeedbackCommand({
      repo,
      pr: 7,
      config: cfg,
      provider: new FakeVcs(repo),
      state,
      runner: new FakeRunner([]),
      store: fakeStore() as never,
      classifierModel: "openai/effective",
      runFeedback: async (input) => {
        seen.push(input.modelOverrides, input.classifierModel);
        return feedbackResult();
      },
    });
    expect(seen).toEqual([undefined, "openai/effective"]);
    expect(JSON.stringify(cfg)).toBe(before);
    state.close();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test.serial("feedback closes owned db when provider construction fails", async () => {
  const repo = await repoWithChange();
  const originalOpen = StateDb.open;
  let closes = 0;
  StateDb.open = async () =>
    ({
      close: () => {
        closes += 1;
      },
    }) as StateDb;
  const config = ConfigSchema.parse({ github: { auth: "gh" } });
  (config.github as { auth: "app" | "gh"; app_id?: number }).auth = "app";
  try {
    await expect(runFeedbackCommand({ repo, pr: 1, config })).rejects.toThrow(/app_id/);
    expect(closes).toBe(1);
  } finally {
    StateDb.open = originalOpen;
    await rm(repo, { recursive: true, force: true });
  }
});

test("feedback command passes app bot identity once", async () => {
  const repo = await repoWithChange();
  try {
    const provider = new FakeVcs(repo);
    const state = await StateDb.open(":memory:");
    const seen: unknown[] = [];
    const result = await runFeedbackCommand({
      repo,
      pr: 7,
      config: ConfigSchema.parse({ github: { auth: "app", app_id: 1 }, hindsight: { enabled: false } }),
      provider,
      state,
      runner: new FakeRunner([]),
      store: fakeStore() as never,
      runFeedback: async (input) => {
        seen.push(input.expectedBotLogin);
        return feedbackResult();
      },
    });
    expect(result.exitCode).toBe(0);
    expect(seen).toEqual(["revu[bot]"]);
    expect(provider.currentUserCalls).toBe(1);
    state.close();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("PR flow preserves review error when terminal sink fails", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const controller = new AbortController();
  const runner = new FakeRunner([]);
  runner.run = async () => {
    controller.abort(new Error("review boom"));
    throw new Error("review boom");
  };
  let terminal = false;
  try {
    await expect(
      runPrReview({
        number: 1,
        repo,
        config,
        runner,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: noStatic,
        state,
        outputFormat: "stream-json",
        signal: controller.signal,
        stdout: (line) => {
          if (!line.includes('"type":"run.failed"')) return;
          terminal = true;
          throw new Error("sink boom");
        },
      }),
    ).rejects.toThrow("review boom");
    expect(terminal).toBe(true);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("PR flow passes repo-wide rejected set and records only learning suppressions", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const fp = findingFingerprint({
    repo: "owner/name",
    file: "a.ts",
    kind: "bug",
    rule_id: "r1",
    lineText: "two",
  });
  try {
    state.startRun({ id: "seed", repo: "owner/name", pr: 99, mode: "pr" });
    state.recordSuccessfulPost({
      repo: "owner/name",
      pr: 99,
      head_sha: "0123456789012345678901234567890123456789",
      summary_comment_id: "s0",
      run_id: "seed",
      tokens_est: 0,
      findings: [
        { finding: { ...finding({ title: "reject me", rule_id: "r1" }), fingerprint: fp }, comment_id: "c0" },
      ],
    });
    state.updateFindingOutcome({ repo: "owner/name", pr: 99, fingerprint: fp, outcome: "rejected" });
    const store = fakeStore([
      {
        id: "L1",
        kind: "exception",
        scope: "path",
        pattern: "a.ts",
        statement: "allow",
        source: { pr: 1, thread: "t", author: "teacher" },
        hits: 0,
        last_hit: null,
        created: new Date().toISOString(),
      },
    ]);
    const provider = new FakeVcs(repo);
    await runPrReview({
      number: 1,
      repo,
      post: true,
      config,
      runner: new FakeRunner([
        JSON.stringify([
          finding({ title: "reject me", rule_id: "r1" }),
          finding({ title: "suppressed", body: "allow" }),
        ]),
      ]),
      provider,
      context: ctx(),
      staticRunner: noStatic,
      state,
      learningStore: store as never,
    });
    expect(provider.postCalls[0]?.summaryMarkdown).toContain("Inline comments: 0");
    expect(store.hits).toEqual(["L1"]);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("learnings list filters exactly and rm reports missing ids", async () => {
  const repo = await repoWithChange();
  try {
    await mkdir(join(repo, ".revu"));
    await writeFile(
      join(repo, ".revu", "learnings.yaml"),
      "- id: L-0002\n  kind: exception\n  scope: path\n  pattern: a.ts\n  rule_id: exact\n  statement: second\n  source: { pr: 1, thread: t, author: teacher }\n  hits: 2\n  last_hit: null\n  created: 2026-01-01T00:00:00.000Z\n- id: L-0001\n  kind: exception\n  scope: path\n  pattern: a.ts\n  rule_id: exact-extra\n  statement: first\n  source: { pr: 1, thread: t, author: teacher }\n  hits: 1\n  last_hit: null\n  created: 2026-01-01T00:00:00.000Z\n",
    );
    const cfg = ConfigSchema.parse({ repos: [{ path: repo, learnings: "repo" }] });
    const out: string[] = [];
    await listLearningsCommand({ repo, config: cfg, rule: "exact", stdout: (s) => out.push(s) });
    expect(out.join("\n")).toContain("L-0002\tpath");
    expect(out.join("\n")).not.toContain("exact-extra");
    await removeLearningCommand({ repo, config: cfg, id: "L-0002", stdout: () => {} });
    await expect(removeLearningCommand({ repo, config: cfg, id: "L-9999" })).rejects.toThrow(
      "learning not found",
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("loadConfig expands and canonicalizes repo paths", async () => {
  const repo = await repoWithChange();
  const cfgPath = join(repo, "cfg.toml");
  await writeFile(cfgPath, `[[repos]]\npath = "${repo}/."\n`);
  const cfg = await loadConfig(cfgPath);
  expect(cfg.repos[0]?.path).toBe(await realpath(repo));
  await rm(repo, { recursive: true, force: true });
});

test("promotion creates .revu.yaml beside CodeRabbit without changing its source", async () => {
  const repo = await repoWithChange();
  const cfg = ConfigSchema.parse({ repos: [{ path: repo, learnings: "repo" }] });
  const learning =
    '- id: L-0001\n  kind: exception\n  scope: repo\n  pattern: "**"\n  statement: allow direct code\n  source: { pr: 1, thread: t, author: teacher }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01T00:00:00.000Z\n';
  const source = "# keep source\nreviews:\n  profile: chill\n  path_instructions: []\n";
  try {
    await mkdir(join(repo, ".revu"));
    await writeFile(join(repo, ".revu", "learnings.yaml"), learning);
    await writeFile(join(repo, ".coderabbit.yaml"), source);
    const preview = await previewLearningPromotion({ id: "L-0001", repo, config: cfg });
    expect(preview.targetPath).toBe(join(await realpath(repo), ".revu.yaml"));
    expect(preview.targetExists).toBe(false);
    expect(preview.warning).toContain("time-bounded exceptions");
    const results = await Promise.allSettled([
      applyLearningPromotion({ preview, repo, config: cfg }),
      applyLearningPromotion({ preview, repo, config: cfg }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await readFile(join(repo, ".coderabbit.yaml"), "utf8")).toBe(source);
    expect(await readFile(join(repo, ".revu.yaml"), "utf8")).toContain("profile: chill");
    expect(await readFile(join(repo, ".revu", "learnings.yaml"), "utf8")).toBe(learning);
    await writeFile(join(repo, ".revu.yaml"), "");
    const emptyTarget = await previewLearningPromotion({ id: "L-0001", repo, config: cfg });
    expect(emptyTarget.targetExists).toBe(true);
    await applyLearningPromotion({ preview: emptyTarget, repo, config: cfg });
    expect(await readFile(join(repo, ".revu.yaml"), "utf8")).toContain("allow direct code");
    await rm(join(repo, ".revu.yaml"));
    await symlink(join(repo, ".coderabbit.yaml"), join(repo, ".revu.yaml"));
    await expect(previewLearningPromotion({ id: "L-0001", repo, config: cfg })).rejects.toThrow(
      /must not be a symlink/,
    );
    expect(await readFile(join(repo, ".coderabbit.yaml"), "utf8")).toBe(source);
    await rm(join(repo, ".revu.yaml"));
    await symlink(join(repo, "missing.yaml"), join(repo, ".revu.yaml"));
    await expect(previewLearningPromotion({ id: "L-0001", repo, config: cfg })).rejects.toThrow(
      /must not be a symlink/,
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("promotion command creates canonical config from no config and stays idempotent", async () => {
  const repo = await repoWithChange();
  const cfg = ConfigSchema.parse({ repos: [{ path: repo, learnings: "repo" }] });
  const learning =
    '- id: L-0001\n  kind: exception\n  scope: repo\n  pattern: "**"\n  statement: keep tests focused\n  source: { pr: 1, thread: t, author: teacher }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01T00:00:00.000Z\n';
  try {
    await mkdir(join(repo, ".revu"));
    await writeFile(join(repo, ".revu", "learnings.yaml"), learning);
    const preview = await previewLearningPromotion({ id: "L-0001", repo, config: cfg });
    expect(preview.targetPath).toBe(join(await realpath(repo), ".revu.yaml"));
    expect(preview.targetExists).toBe(false);
    const output: string[] = [];
    await promoteLearningCommand({
      id: "L-0001",
      repo,
      config: cfg,
      confirm: () => true,
      stdout: (text) => output.push(text),
    });
    const written = await readFile(join(repo, ".revu.yaml"), "utf8");
    expect(YAML.parse(written).reviews.path_instructions).toEqual([
      { path: "**", instructions: "keep tests focused" },
    ]);
    expect(written.match(/keep tests focused/g) ?? []).toHaveLength(1);
    expect(output[0]).toContain(".revu.yaml");
    await promoteLearningCommand({ id: "L-0001", repo, config: cfg, confirm: () => true });
    expect(await readFile(join(repo, ".revu.yaml"), "utf8")).toBe(written);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("promotion preserves existing .revu.yaml structure and leaves CodeRabbit read-only", async () => {
  const repo = await repoWithChange();
  const cfg = ConfigSchema.parse({ profiles: { fast: {} }, repos: [{ path: repo, learnings: "repo" }] });
  const learning =
    '- id: L-0001\n  kind: exception\n  scope: repo\n  pattern: "**"\n  statement: preserve comments\n  source: { pr: 1, thread: t, author: teacher }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01T00:00:00.000Z\n';
  const legacy = "# legacy remains untouched\nreviews: { profile: chill }\nrevu: { profile: deep }\n";
  const existing = "# top\nreviews: {}\n# keep this\nrevu:\n  profile: fast\n";
  try {
    await mkdir(join(repo, ".revu"));
    await writeFile(join(repo, ".revu", "learnings.yaml"), learning);
    await writeFile(join(repo, ".coderabbit.yaml"), legacy);
    await writeFile(join(repo, ".revu.yaml"), existing);
    await promoteLearningCommand({ id: "L-0001", repo, config: cfg, confirm: () => true });
    const written = await readFile(join(repo, ".revu.yaml"), "utf8");
    expect(written).toContain("# top");
    expect(written).toContain("# keep this");
    expect(written).toContain("profile: fast");
    expect(written.indexOf("reviews:")).toBeLessThan(written.indexOf("revu:"));
    expect(written.match(/preserve comments/g) ?? []).toHaveLength(1);
    expect(await readFile(join(repo, ".coderabbit.yaml"), "utf8")).toBe(legacy);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("promotion cancellation and invalid learning leave canonical target absent", async () => {
  const repo = await repoWithChange();
  const cfg = ConfigSchema.parse({ repos: [{ path: repo, learnings: "repo" }] });
  const valid =
    '- id: L-0001\n  kind: exception\n  scope: repo\n  pattern: "**"\n  statement: do not write\n  source: { pr: 1, thread: t, author: teacher }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01T00:00:00.000Z\n';
  try {
    await mkdir(join(repo, ".revu"));
    await writeFile(join(repo, ".revu", "learnings.yaml"), valid);
    const output: string[] = [];
    await expect(
      promoteLearningCommand({
        id: "L-0001",
        repo,
        config: cfg,
        confirm: () => false,
        stdout: (text) => output.push(text),
      }),
    ).rejects.toThrow("promotion not confirmed");
    expect(output[0]).toContain(".revu.yaml");
    await expect(lstat(join(repo, ".revu.yaml"))).rejects.toThrow();
    await writeFile(
      join(repo, ".revu", "learnings.yaml"),
      valid.replace('pattern: "**"', "pattern: ../outside/**"),
    );
    await expect(
      promoteLearningCommand({ id: "L-0001", repo, config: cfg, confirm: () => true }),
    ).rejects.toThrow();
    await expect(lstat(join(repo, ".revu.yaml"))).rejects.toThrow();
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("promotion rejects selection races and serializes learning mutation", async () => {
  const repo = await repoWithChange();
  const cfg = ConfigSchema.parse({ repos: [{ path: repo, learnings: "repo" }] });
  const learning =
    '- id: L-0001\n  kind: exception\n  scope: repo\n  pattern: "**"\n  statement: allow direct code\n  source: { pr: 1, thread: t, author: teacher }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01T00:00:00.000Z\n';
  const source = "reviews:\n  path_instructions: []\n";
  try {
    await mkdir(join(repo, ".revu"));
    await writeFile(join(repo, ".revu", "learnings.yaml"), learning);
    await writeFile(join(repo, ".coderabbit.yaml"), source);
    let preview = await previewLearningPromotion({ id: "L-0001", repo, config: cfg });
    __promotionTestHooks.beforePublication = () =>
      writeFile(join(repo, ".revu.yml"), "reviews: { path_instructions: [] }\n");
    await expect(applyLearningPromotion({ preview, repo, config: cfg })).rejects.toThrow(
      "applicable .revu.yml blocks promotion",
    );
    await expect(lstat(join(repo, ".revu.yaml"))).rejects.toThrow();
    expect(await readFile(join(repo, ".coderabbit.yaml"), "utf8")).toBe(source);
    await rm(join(repo, ".revu.yml"));
    preview = await previewLearningPromotion({ id: "L-0001", repo, config: cfg });
    __promotionTestHooks.beforePublication = () =>
      symlink(join(repo, ".coderabbit.yaml"), join(repo, ".revu.yaml"));
    await expect(applyLearningPromotion({ preview, repo, config: cfg })).rejects.toThrow(
      "must not be a symlink",
    );
    expect(await readFile(join(repo, ".coderabbit.yaml"), "utf8")).toBe(source);
    await rm(join(repo, ".revu.yaml"));
    preview = await previewLearningPromotion({ id: "L-0001", repo, config: cfg });
    const external = "reviews: { path_instructions: [external] }\n";
    __promotionTestHooks.beforePublication = () => writeFile(join(repo, ".revu.yaml"), external);
    await expect(applyLearningPromotion({ preview, repo, config: cfg })).rejects.toThrow(
      "promotion target changed",
    );
    expect(await readFile(join(repo, ".revu.yaml"), "utf8")).toBe(external);
    expect(await readFile(join(repo, ".coderabbit.yaml"), "utf8")).toBe(source);
    await rm(join(repo, ".revu.yaml"));
    preview = await previewLearningPromotion({ id: "L-0001", repo, config: cfg });
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    __promotionTestHooks.beforePublication = async () => {
      enter();
      await blocked;
    };
    const publishing = applyLearningPromotion({ preview, repo, config: cfg });
    await entered;
    const store = LearningStore.forRepo("repo", "owner/name", repo);
    const current = (await store.list())[0];
    if (!current) throw new Error("missing learning");
    let mutationDone = false;
    const mutation = store
      .updateIfUnchanged(current.id, learningRecordHash(current), { statement: "allow revised code" })
      .then((result) => {
        mutationDone = true;
        return result;
      });
    await Promise.resolve();
    expect(mutationDone).toBe(false);
    release();
    await publishing;
    expect(await mutation).toBe(true);
    expect(await readFile(join(repo, ".revu.yaml"), "utf8")).toContain("allow direct code");
    expect((await store.list())[0]?.statement).toBe("allow revised code");
  } finally {
    __promotionTestHooks.beforePublication = undefined;
    await rm(repo, { recursive: true, force: true });
  }
});

test("promotion rejects a no-replace link race and removes its temp file", async () => {
  const repo = await repoWithChange();
  const cfg = ConfigSchema.parse({ repos: [{ path: repo, learnings: "repo" }] });
  const learning =
    '- id: L-0001\n  kind: exception\n  scope: repo\n  pattern: "**"\n  statement: allow direct code\n  source: { pr: 1, thread: t, author: teacher }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01T00:00:00.000Z\n';
  const source = "reviews:\n  path_instructions: []\n";
  const competing = "reviews: { path_instructions: [competing] }\n";
  try {
    await mkdir(join(repo, ".revu"));
    await writeFile(join(repo, ".revu", "learnings.yaml"), learning);
    await writeFile(join(repo, ".coderabbit.yaml"), source);
    const preview = await previewLearningPromotion({ id: "L-0001", repo, config: cfg });
    __promotionTestHooks.beforeNewTargetLink = () => writeFile(join(repo, ".revu.yaml"), competing);
    await expect(applyLearningPromotion({ preview, repo, config: cfg })).rejects.toThrow(
      "promotion target changed; preview again",
    );
    expect(await readFile(join(repo, ".revu.yaml"), "utf8")).toBe(competing);
    expect(await readFile(join(repo, ".coderabbit.yaml"), "utf8")).toBe(source);
    expect((await readdir(repo)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  } finally {
    __promotionTestHooks.beforeNewTargetLink = undefined;
    await rm(repo, { recursive: true, force: true });
  }
});

test("promotion translates nested patterns and rechecks source before publication", async () => {
  const repo = await repoWithChange();
  const learning =
    "- id: L-0001\n  kind: exception\n  scope: path\n  pattern: packages/app/src/**/*.ts\n  statement: use app convention\n  source: { pr: 1, thread: t, author: teacher }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01T00:00:00.000Z\n";
  const source = "reviews:\n  path_instructions:\n    - path: lib/**\n      instructions: existing\n";
  try {
    await mkdir(join(repo, ".revu"));
    await mkdir(join(repo, "packages", "app", "src"), { recursive: true });
    await writeFile(join(repo, ".revu", "learnings.yaml"), learning);
    await writeFile(join(repo, "packages", "app", ".coderabbit.yaml"), source);
    await writeFile(join(repo, "packages", "app", "src", "a.ts"), "export {};\n");
    const cfg = ConfigSchema.parse({ repos: [{ path: repo, learnings: "repo" }] });
    const preview = await previewLearningPromotion({ id: "L-0001", repo, config: cfg });
    expect(preview.targetPath).toBe(join(await realpath(repo), "packages", "app", ".revu.yaml"));
    expect(preview.text).toContain("path: src/**/*.ts");
    await applyLearningPromotion({ preview, repo, config: cfg });
    expect((await matchRules(repo, ["packages/app/src/a.ts"])).get("packages/app/src/a.ts")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "src/**/*.ts", instructions: "use app convention" }),
      ]),
    );
    await rm(join(repo, "packages", "app", ".revu.yaml"));
    const raced = await previewLearningPromotion({ id: "L-0001", repo, config: cfg });
    __promotionTestHooks.beforePublication = () =>
      writeFile(join(repo, "packages", "app", ".coderabbit.yaml"), `${source}# changed\n`);
    await expect(applyLearningPromotion({ preview: raced, repo, config: cfg })).rejects.toThrow(
      "promotion source changed",
    );
    await expect(lstat(join(repo, "packages", "app", ".revu.yaml"))).rejects.toThrow();
  } finally {
    __promotionTestHooks.beforePublication = undefined;
    await rm(repo, { recursive: true, force: true });
  }
});

test("interrupted promotion keeps target and removes its temp file", async () => {
  const repo = await repoWithChange();
  const cfg = ConfigSchema.parse({ repos: [{ path: repo, learnings: "repo" }] });
  const before = "# comment\nreviews:\n  path_instructions: []\n";
  try {
    await mkdir(join(repo, ".revu"));
    await writeFile(
      join(repo, ".revu", "learnings.yaml"),
      '- id: L-0001\n  kind: exception\n  scope: repo\n  pattern: "**"\n  statement: allow direct code\n  source: { pr: 1, thread: t, author: teacher }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01T00:00:00.000Z\n',
    );
    await writeFile(join(repo, ".coderabbit.yaml"), before);
    await writeFile(join(repo, ".revu.yaml"), before);
    const preview = await previewLearningPromotion({ id: "L-0001", repo, config: cfg });
    expect(preview.targetPath).toBe(join(await realpath(repo), ".revu.yaml"));
    expect(preview.diff).toContain("+  path_instructions:");
    __learningTestHooks.beforeRename = () => {
      throw new Error("interrupted");
    };
    await expect(applyLearningPromotion({ preview, repo, config: cfg })).rejects.toThrow("interrupted");
    expect(await readFile(join(repo, ".coderabbit.yaml"), "utf8")).toBe(before);
    expect(await readFile(join(repo, ".revu.yaml"), "utf8")).toBe(before);
    expect((await readdir(repo)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  } finally {
    __learningTestHooks.beforeRename = undefined;
    await rm(repo, { recursive: true, force: true });
  }
});

test("conflicts use effective path rules and report unavailable assessment", async () => {
  const repo = await repoWithChange();
  const cfg = ConfigSchema.parse({ repos: [{ path: repo, learnings: "repo" }] });
  try {
    await mkdir(join(repo, ".revu"));
    await writeFile(
      join(repo, ".revu", "learnings.yaml"),
      '- id: L-0001\n  kind: exception\n  scope: repo\n  pattern: "**"\n  statement: never require wrappers\n  source: { pr: 1, thread: t, author: teacher }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01T00:00:00.000Z\n',
    );
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src", "a.ts"), "export {};\n");
    await git(repo, ["add", "src/a.ts"]);
    await writeFile(
      join(repo, ".coderabbit.yaml"),
      "reviews:\n  path_instructions:\n    - path: src/**/*.ts\n      instructions: require wrappers\n",
    );
    const calls: RunOptions[] = [];
    const runner = {
      name: "fake",
      check: async () => ({ ok: true, detail: "ok" }),
      run: async (opts: RunOptions) => {
        calls.push(opts);
        return {
          text: '```json\n{"conflict":true,"reason":"opposes rule"}\n```',
          usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, turns: 0 },
        };
      },
    };
    const result = await assessLearningConflicts({ repo, config: cfg, runner: runner as never });
    expect(result).toMatchObject({
      status: "ok",
      total: 1,
      examined: 1,
      conflicts: [{ id: "L-0001", reason: "opposes rule" }],
    });
    const cwd = calls[0]?.cwd;
    expect(cwd).toBeTruthy();
    expect(cwd).not.toBe(repo);
    expect(calls[0]?.model).toBe(cfg.models.classifier);
    expect(calls[0]?.prompt).toContain("EFFECTIVE RULES");
    expect(calls[0]?.prompt).toContain("never require wrappers");
    if (cwd) await expect(lstat(cwd)).rejects.toThrow();
    const failed = await assessLearningConflicts({
      repo,
      config: cfg,
      runner: {
        ...runner,
        run: async () => {
          throw new Error("runner failed");
        },
      } as never,
    });
    expect(failed).toMatchObject({ status: "unknown", reason: "runner failed" });
    expect((await assessLearningConflicts({ repo, config: cfg })).status).toBe("unknown");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("conflicts cap classifier learning/rule pairs", async () => {
  const repo = await repoWithChange();
  const cfg = ConfigSchema.parse({ repos: [{ path: repo, learnings: "repo" }] });
  try {
    await mkdir(join(repo, ".revu"));
    await writeFile(
      join(repo, ".revu", "learnings.yaml"),
      Array.from(
        { length: 20 },
        (_, index) =>
          `- id: L-${String(index + 1).padStart(4, "0")}\n  kind: exception\n  scope: repo\n  pattern: "**"\n  statement: learning ${index}\n  source: { pr: 1, thread: t${index}, author: teacher }\n  hits: 0\n  last_hit: null\n  created: 2026-01-01T00:00:00.000Z\n`,
      ).join(""),
    );
    let calls = 0;
    const result = await assessLearningConflicts({
      repo,
      config: cfg,
      rules: [
        { rule_id: "yaml:a#one", path: "a", instructions: "one" },
        { rule_id: "yaml:a#two", path: "a", instructions: "two" },
      ] as never,
      runner: {
        name: "fake",
        check: async () => ({ ok: true, detail: "ok" }),
        run: async () => {
          calls += 1;
          return {
            text: '```json\n{"conflict":false,"reason":"none"}\n```',
            usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, turns: 0 },
          };
        },
      } as never,
    });
    expect(result).toMatchObject({ status: "partial", total: 20, examined: 20, truncated: true });
    expect(result.reason).toContain("cap reached");
    expect(calls).toBe(20);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("PR cheap test plan uses routed models and sample count", async () => {
  const repo = await repoWithTestChange(true);
  const state = await StateDb.open(":memory:");
  const runner = new FakeRunner([]);
  const plan: string[] = [];
  try {
    const result = await runPrReview({
      number: 1,
      repo,
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        models: {
          correctness: "openai/normal",
          correctness_tests: "openai/test-only",
          guidelines: "openai/guidelines",
          security: "openai/security",
        },
        review: {
          reviewers: ["correctness", "guidelines", "security"],
          review_tests: "cheap",
          samples: { correctness: 2, guidelines: 3, security: 4 },
        },
        review_explicit_overrides: ["reviewers", "samples"],
      }),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: noStatic,
      state,
      stderr: (text) => plan.push(text),
    });
    expect(result.exitCode).toBe(0);
    expect(plan).toContain(
      "Plan: profile standard (selected by global: standard; high risk entries: 0), scope full (no prior head): 1 of 1 files, 1 chunks, 3 reviewers, routed tasks: correctness 2, guidelines 3, security 4, cap: 30 turns / 300 s → 9 review runs + verify",
    );
    expect(
      runner.calls.map(({ agent, model, variant }) => `${agent}:${model}:${variant}`).toSorted(),
    ).toEqual(
      [
        ...Array(2).fill("reviewer:openai/test-only:medium"),
        ...Array(3).fill("reviewer:openai/guidelines:low"),
        ...Array(4).fill("reviewer:openai/security:medium"),
      ].toSorted(),
    );
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("PR policy-skipped test reviewers are absent from routed plan", async () => {
  const repo = await repoWithTestChange(true);
  const state = await StateDb.open(":memory:");
  const runner = new FakeRunner([]);
  const plan: string[] = [];
  try {
    const result = await runPrReview({
      number: 1,
      repo,
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        models: {
          correctness: "openai/normal",
          guidelines: "openai/guidelines",
          security: "openai/security",
        },
        review: {
          reviewers: ["correctness", "guidelines", "security"],
          review_tests: "skip",
          samples: { correctness: 2, guidelines: 3, security: 4 },
        },
        review_explicit_overrides: ["reviewers", "samples"],
      }),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: noStatic,
      state,
      stderr: (text) => plan.push(text),
    });
    expect(result.exitCode).toBe(0);
    expect(plan).toContain(
      "Plan: profile standard (selected by global: standard; high risk entries: 0), scope full (no prior head): 1 of 1 files, 1 chunks, 1 reviewers, routed tasks: guidelines 3, cap: 30 turns / 300 s → 3 review runs + verify",
    );
    expect(runner.calls).toHaveLength(3);
    expect(runner.calls.map((call) => call.model)).toEqual([
      "openai/guidelines",
      "openai/guidelines",
      "openai/guidelines",
    ]);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("PR planned-run guard counts only routed runnable test tasks", async () => {
  const repo = await repoWithTestChange();
  const state = await StateDb.open(":memory:");
  try {
    const skipped = await runPrReview({
      number: 1,
      repo,
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { reviewers: ["correctness", "security"], review_tests: "skip", max_planned_runs: 1 },
        review_explicit_overrides: ["reviewers"],
      }),
      runner: new FakeRunner([]),
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: noStatic,
      state,
    });
    expect(skipped.exitCode).toBe(0);
    const runner = new FakeRunner([]);
    const refused = await runPrReview({
      number: 1,
      repo,
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: {
          reviewers: ["correctness", "security"],
          review_tests: "cheap",
          samples: { correctness: 2, security: 2 },
          max_planned_runs: 3,
        },
        review_explicit_overrides: ["reviewers", "samples"],
      }),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: noStatic,
      state,
    });
    expect(refused).toMatchObject({ exitCode: 2, plannedRuns: 6, maxPlannedRuns: 3 });
    expect(runner.calls).toEqual([]);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("PR deep profile routes test correctness through normal model", async () => {
  const repo = await repoWithTestChange();
  const state = await StateDb.open(":memory:");
  const runner = new FakeRunner([]);
  try {
    const result = await runPrReview({
      number: 1,
      repo,
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        models: { correctness: "openai/normal", correctness_tests: "openai/test-only" },
        review: { profile: "deep", reviewers: ["correctness"], samples: { correctness: 1 } },
        review_explicit_overrides: ["reviewers", "samples"],
      }),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: noStatic,
      state,
    });
    expect(result.exitCode).toBe(0);
    expect(runner.calls.map((call) => call.model)).toEqual(["openai/normal"]);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("FakeRunner accepts compact and spaced documentation candidates", async () => {
  const candidates = [
    { candidate_id: "documentation-1", group_id: "a".repeat(64), id: "11111111-1111-1111-1111-111111111111" },
    { candidate_id: "documentation-2", group_id: "b".repeat(64), id: "22222222-2222-2222-2222-222222222222" },
  ];
  for (const fixture of [JSON.stringify(candidates), JSON.stringify(candidates, null, 2)]) {
    const runner = new FakeRunner([]);
    const inventory = await runner.run({
      agent: "verifier",
      prompt: `# Documentation inventory\n${fixture}`,
    } as RunOptions);
    expect(JSON.parse(inventory.text).map((item: { candidate_id: string }) => item.candidate_id)).toEqual(
      candidates.map((candidate) => candidate.candidate_id),
    );
    const verification = await runner.run({ agent: "verifier", prompt: fixture } as RunOptions);
    const documentation = JSON.parse(verification.text).map(
      (item: { documentation?: { candidate_id: string; group_id: string } }) => ({
        candidate_id: item.documentation?.candidate_id,
        group_id: item.documentation?.group_id,
      }),
    );
    expect(documentation).toEqual(
      candidates.map(({ candidate_id, group_id }) => ({ candidate_id, group_id })),
    );
  }
});

class FakeRunner {
  readonly name = "fake";
  calls: RunOptions[] = [];
  constructor(private outputs: string[]) {}
  async run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts);
    if (opts.agent === "verifier" && opts.prompt.includes("# Documentation inventory")) {
      const candidateIds = [...opts.prompt.matchAll(/"candidate_id"\s*:\s*"(documentation-\d+)"/g)].map(
        (m) => m[1],
      );
      return {
        text: JSON.stringify(
          candidateIds.map((candidate_id) => ({
            candidate_id,
            classification: "repository_only",
            claims: [],
          })),
        ),
        tokens_est: 1,
        steps: 1,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      };
    }
    if (opts.agent === "verifier") {
      const ids = [
        ...new Set(opts.prompt.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? []),
      ];
      const documentation = [
        ...opts.prompt.matchAll(
          /"candidate_id"\s*:\s*"(documentation-\d+)"\s*,\s*"group_id"\s*:\s*"([0-9a-f]{64})"/g,
        ),
      ];
      return {
        text: JSON.stringify(
          ids.map((id, index) => ({
            id,
            verdict: "real",
            line: 2,
            reason: "ok",
            ...(documentation[index]
              ? {
                  documentation: {
                    candidate_id: documentation[index]?.[1],
                    group_id: documentation[index]?.[2],
                    claims: [],
                  },
                  reason_source: "repository",
                  evidence_claims: [],
                }
              : {}),
          })),
        ),
        tokens_est: 1,
        steps: 1,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      };
    }
    return {
      text: correctnessOutput(opts.prompt, this.outputs.shift() ?? "[]"),
      tokens_est: 1,
      steps: 1,
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    };
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

function correctnessOutput(prompt: string, text: string): string {
  return prompt.includes("## Role instructions: correctness")
    ? `<!-- lenses -->
contracts: checked, none
lifecycle: checked, none
error flow: checked, none
placeholders/drift: checked, none
persistence: checked, none
concurrency/ordering: checked, none
inputs and boundaries: checked, none
<!-- /lenses -->
${text}`
    : text;
}
class FakeVcs implements VcsProvider {
  readonly name = "fake";
  postCalls: ReviewPostOptions[] = [];
  currentPr = 0;
  currentPrCalls: string[] = [];
  currentUserCalls = 0;
  currentUserError?: Error;
  constructor(private repo: string) {}
  async currentPrNumber(repoPath: string) {
    this.currentPrCalls.push(repoPath);
    if (!this.currentPr) throw new Error("current branch PR unavailable");
    return this.currentPr;
  }
  async prInfo(ref: PrRef): Promise<PrInfo> {
    return {
      ...ref,
      repo: "owner/name",
      base_sha: await gitOut(this.repo, ["rev-parse", "HEAD~1"]),
      head_sha: await gitOut(this.repo, ["rev-parse", "HEAD"]),
      base_ref: "main",
      head_ref: "pr",
      author: "bob",
    };
  }
  async prDiff() {
    return "";
  }
  async listOpenPrs() {
    return [];
  }
  async checkoutWorktree(_ref: PrRef, dest: string) {
    await git(this.repo, ["clone", this.repo, dest]);
  }
  async postReview(_ref: PrRef, opts: ReviewPostOptions) {
    this.postCalls.push(opts);
    return {
      commentIds: Object.fromEntries(opts.comments.map((c, i) => [c.fingerprint, `c${i}`])),
      summaryId: "s",
    };
  }
  async currentUser() {
    this.currentUserCalls += 1;
    if (this.currentUserError) throw this.currentUserError;
    return "revu[bot]";
  }
  async listThreads() {
    return { status: "ok" as const, threads: [], notes: [] };
  }
  async reply() {}
  async resolveThread() {}
  async checkRunAnnotations() {
    return { status: "ok" as const, annotations: [] };
  }
  async downloadArtifact() {
    return "missing" as const;
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}
function fakeStore(items: Learning[] = []) {
  return {
    path: "",
    hits: [] as string[],
    list: async () => items,
    load: async () => ({ learnings: items, diagnostics: [] }),
    matchMany: async (files: string[]) => LearningStore.matchLoaded(items, files),
    addLearning: async () => undefined,
    remove: async (id: string) => {
      if (!items.some((i) => i.id === id)) throw new Error(`learning not found: ${id}`);
    },
    recordHits: async function (this: { hits: string[] }, ids: string[]) {
      this.hits.push(...ids);
    },
  };
}
function feedbackResult(): FeedbackResult {
  return {
    status: "ok",
    processed: 0,
    learned: 0,
    acked: 0,
    resolved: 0,
    trusted: 0,
    ignored: 0,
    actionable: 0,
    questions: 0,
    diagnostics: [],
  };
}
const noStatic = () => ({
  kind: "host" as const,
  run: async () => ({ tool: "none", status: "skipped" as const, findings: [] }),
});
function ctx() {
  return {
    name: "ctx",
    toolHints: () => "ctx",
    riskReport: async (): Promise<RiskReport> => ({ status: "ok", summary: "ok", entries: [] }),
    excerpt: async () => "",
    check: async () => ({ ok: true, detail: "ok" }),
  };
}
function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: crypto.randomUUID(),
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "a.ts",
    line: 2,
    title: "bug",
    body: "body",
    confidence: 1,
    verdict: "n/a",
    ...overrides,
  };
}
async function repoWithChange(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p4c-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await writeFile(join(dir, "a.ts"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  await writeFile(join(dir, "a.ts"), "one\ntwo\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "head"]);
  return dir;
}

async function repoWithTestChange(withRule = false): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p4c-test-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await writeFile(join(dir, "a.test.ts"), "one\n");
  if (withRule)
    await writeFile(
      join(dir, ".coderabbit.yaml"),
      "reviews:\n  path_instructions:\n    - path: '*.test.ts'\n      instructions: test rules\n",
    );
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  await writeFile(join(dir, "a.test.ts"), "one\ntwo\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "head"]);
  return dir;
}
async function git(cwd: string, args: string[]) {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([p.exited, new Response(p.stderr).text()]);
  if (code) throw new Error(stderr);
}
async function gitOut(cwd: string, args: string[]) {
  const p = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  if (code) throw new Error(stderr);
  return stdout.trim();
}
