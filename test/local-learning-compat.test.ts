import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardRepoPaths } from "../src/cli/index.ts";
import { resolveLearningContext } from "../src/cli/learning-context.ts";
import { applyLearningPromotion, previewLearningPromotion } from "../src/cli/learnings.ts";
import { runLocalReview, safeRepoKey } from "../src/cli/local.ts";
import { withLegacyLocalLearnings } from "../src/cli/local-learnings.ts";
import { legacyReviewDirectories, localReviewRoot } from "../src/cli/local-repo.ts";
import { runReviewWithTui, runTuiCommand } from "../src/cli/tui.ts";
import { ConfigSchema } from "../src/config.ts";
import { applyTriage } from "../src/feedback/triage.ts";
import { LearningStore } from "../src/memory/learnings.ts";
import { canonicalRepoPaths } from "../src/path.ts";
import { buildMemoryProvider } from "../src/providers.ts";
import { StateDb } from "../src/state/db.ts";
import type { Theme, ThemePicker } from "../src/tui/theme.ts";
import type { Finding } from "../src/types.ts";

test("TUI undo follows the latest same-store action across runs but never crosses stores", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-undo-session-"));
  const db = await StateDb.open(":memory:");
  try {
    const root = await realpath(repo);
    const nested = join(root, "src");
    await mkdir(nested);
    expect(Bun.spawnSync(["git", "init"], { cwd: root }).exitCode).toBe(0);
    expect(
      Bun.spawnSync(["git", "remote", "add", "origin", "git@github.com:owner/undo-session.git"], {
        cwd: root,
      }).exitCode,
    ).toBe(0);
    const key = await safeRepoKey(root);
    const config = ConfigSchema.parse({
      repos: [
        { path: root, learnings: "repo" },
        { path: nested, learnings: "repo" },
      ],
      hindsight: { enabled: false },
    });
    for (const [index, id, mode] of [
      [1, "A", "branch"],
      [2, "B", "branch"],
      [3, "C", "scan"],
    ] as const) {
      const finding: Finding = {
        id: `f-${id}`,
        fingerprint: String(index).repeat(40),
        source: "correctness",
        kind: "bug",
        severity: "high",
        file: "src/a.ts",
        line: 1,
        title: id,
        body: "Body",
        confidence: 1,
        verdict: "real",
      };
      db.startRun({ id, repo: key, mode });
      db.retainOutcome(key, finding, "open");
      db.appendOutputEvent({
        type: "run.started",
        ts: new Date().toISOString(),
        run_id: id,
        mode,
        repo: key,
        profile: "standard",
        reason: "fixture",
        plan: {
          chunks: 0,
          reviewers: [],
          samples: { correctness: 0, guidelines: 0, security: 0 },
          review_runs: 0,
        },
      });
      db.appendOutputEvent({ type: "finding.added", ts: new Date().toISOString(), run_id: id, finding });
    }
    const primary = LearningStore.forRepo("repo", key, root);
    const scan = LearningStore.forRepo("repo", key, nested);
    await runTuiCommand({
      state: db,
      config,
      repoPaths: await canonicalRepoPaths([root, nested]),
      theme: {} as Theme,
      themePicker: {} as ThemePicker,
      runApp: async ({ callbacks }) => {
        const triage = callbacks.onTriage;
        if (!triage) throw new Error("missing triage");
        const ref = (id: string) => ({ runId: id, id: `f-${id}` });
        const reject = async (id: string) => {
          await callbacks.onOpenRun(id);
          const loaded = await triage.loadTriage(ref(id));
          expect(
            (
              await triage.applyTriage({
                finding: ref(id),
                outcome: "rejected",
                expectedRevision: loaded.revision,
                proposal: {
                  reason: "intentional",
                  candidate: { kind: "preference", statement: `Decision ${id}` },
                },
              })
            ).status,
          ).toBe("committed");
        };
        await reject("A");
        await callbacks.onOpenRun("B");
        expect(await triage.undoLast({ finding: ref("B") })).toMatchObject({
          status: "committed",
          affected: { runId: "A", findingId: "f-A", restoredOutcome: "open" },
        });
        expect(await primary.list()).toEqual([]);
        await reject("A");
        await reject("B");
        await reject("C");
        const scanBefore = await Bun.file(scan.path).text();
        await callbacks.onOpenRun("A");
        expect(await triage.undoLast({ finding: ref("A") })).toMatchObject({
          status: "committed",
          affected: { runId: "B", findingId: "f-B", restoredOutcome: "open" },
        });
        expect(await Bun.file(scan.path).text()).toBe(scanBefore);
        expect((await primary.list()).map((learning) => learning.statement)).toEqual(["Decision A"]);
        expect((await triage.undoLast({ finding: ref("B") })).status).toBe("committed");
        expect(await primary.list()).toEqual([]);
        expect((await triage.undoLast({ finding: ref("A") })).status).toBe("failed");
        expect(await Bun.file(scan.path).text()).toBe(scanBefore);
        await callbacks.onOpenRun("C");
        expect(await triage.undoLast({ finding: ref("C") })).toMatchObject({
          status: "committed",
          affected: { runId: "C", findingId: "f-C" },
        });
        expect(await scan.list()).toEqual([]);
      },
    });
  } finally {
    db.close();
    await rm(repo, { recursive: true, force: true });
  }
});
test("dashboard learning context is canonical before and after opening a same-repo scan", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-dashboard-context-"));
  const db = await StateDb.open(":memory:");
  try {
    const root = await realpath(repo);
    const nested = join(root, "src");
    await mkdir(nested);
    expect(Bun.spawnSync(["git", "init"], { cwd: root }).exitCode).toBe(0);
    expect(
      Bun.spawnSync(["git", "remote", "add", "origin", "git@github.com:owner/dashboard-context.git"], {
        cwd: root,
      }).exitCode,
    ).toBe(0);
    const key = await safeRepoKey(root);
    const config = ConfigSchema.parse({
      repos: [
        { path: root, learnings: "repo" },
        { path: nested, learnings: "repo" },
      ],
    });
    for (const [cwd, statement] of [
      [root, "Canonical root"],
      [nested, "Scan owner"],
    ] as const)
      await LearningStore.forRepo("repo", key, cwd).addLearning({
        kind: "preference",
        scope: "repo",
        pattern: "**",
        statement,
        source: { pr: 0, thread: statement, author: "owner" },
      });
    db.startRun({ id: "scan-context", repo: key, mode: "scan" });
    db.appendOutputEvent({
      type: "run.started",
      ts: new Date().toISOString(),
      run_id: "scan-context",
      mode: "scan",
      repo: key,
      profile: "standard",
      reason: "fixture",
      plan: {
        chunks: 0,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    await runTuiCommand({
      state: db,
      config,
      repoPaths: await canonicalRepoPaths([root, nested]),
      theme: {} as Theme,
      themePicker: {} as ThemePicker,
      runApp: async ({ callbacks }) => {
        const learnings = callbacks.onLearnings;
        if (!learnings) throw new Error("missing learnings");
        const statements = async (runId?: string) =>
          (await learnings.loadLearnings({ repo: key, ...(runId ? { runId } : {}) })).learnings.map(
            ({ learning }) => learning.statement,
          );
        expect(await statements()).toEqual(["Canonical root"]);
        await callbacks.onOpenRun("scan-context");
        expect(await statements("scan-context")).toEqual(["Scan owner"]);
        expect(await statements()).toEqual(["Canonical root"]);
        expect(await statements("scan-context")).toEqual(["Scan owner"]);
        await expect(learnings.loadLearnings({ repo: "other/repo", runId: "scan-context" })).rejects.toThrow(
          "learning run context unavailable",
        );
      },
    });
  } finally {
    db.close();
    await rm(repo, { recursive: true, force: true });
  }
});
test("legacy promotion uses Git coordinates and preserves nearest nested-config pattern translation", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-legacy-promotion-"));
  try {
    await mkdir(join(repo, "src"));
    expect(Bun.spawnSync(["git", "init"], { cwd: repo }).exitCode).toBe(0);
    const root = await realpath(repo);
    const owner = join(root, "src");
    await writeFile(join(owner, ".revu.yaml"), "reviews: {}\n");
    const key = await safeRepoKey(owner);
    const config = ConfigSchema.parse({ repos: [{ path: owner, learnings: "repo" }] });
    const context = await resolveLearningContext({
      config,
      cwd: owner,
      repoKey: key,
      canonical: false,
      gitRootPatterns: true,
    });
    expect(context.repoPath).toBe(owner);
    expect(context.policyPath).toBe(owner);
    expect(context.promotionRoot).toBe(root);
    const learning = await context.store.addLearning({
      kind: "preference",
      scope: "file",
      pattern: "src/a.ts",
      statement: "Nested rule",
      source: { pr: 0, thread: "legacy", author: "owner" },
    });
    const before = await Bun.file(context.store.path).text();
    const preview = await previewLearningPromotion({ config, context, id: learning.id });
    expect(preview.targetPath).toBe(join(owner, ".revu.yaml"));
    expect(preview.text).toContain("path: a.ts");
    expect(preview.text).not.toContain("path: src/a.ts");
    expect((await applyLearningPromotion({ config, context, preview })).exitCode).toBe(0);
    expect(await Bun.file(context.store.path).text()).toBe(before);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
test("dashboard legacy aliases retain nested learning ownership independently of excerpt root", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-legacy-owner-"));
  const db = await StateDb.open(":memory:");
  try {
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src/a.ts"), "root-relative evidence");
    for (const args of [
      ["init"],
      ["config", "user.email", "test@example.com"],
      ["config", "user.name", "Test"],
      ["add", "."],
      ["commit", "-m", "fixture"],
    ])
      expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
    const root = await realpath(repo);
    const subdir = join(root, "src");
    const key = await safeRepoKey(subdir);
    const config = ConfigSchema.parse({
      repos: [
        { path: root, learnings: "repo" },
        { path: subdir, learnings: "repo" },
      ],
      hindsight: { enabled: false },
    });
    const owner = LearningStore.forRepo("repo", key, subdir);
    const wrong = LearningStore.forRepo("repo", await safeRepoKey(root), root);
    await owner.addLearning({
      kind: "preference",
      scope: "file",
      pattern: "src/a.ts",
      statement: "Historical decision",
      source: { pr: 0, thread: "original", author: "owner" },
    });
    await wrong.addLearning({
      kind: "preference",
      scope: "repo",
      pattern: "**",
      statement: "Root must not change",
      source: { pr: 0, thread: "root", author: "owner" },
    });
    const before = await Bun.file(wrong.path).text();
    const learningOwners: Record<string, string> = {};
    const repoPaths = await dashboardRepoPaths(config, root, learningOwners);
    expect(repoPaths[key]).toBe(root);
    expect(learningOwners[key]).toBe(subdir);
    expect(learningOwners["local/arbitrary"]).toBeUndefined();
    const finding: Finding = {
      id: "f",
      fingerprint: "e".repeat(40),
      source: "correctness",
      kind: "bug",
      severity: "high",
      file: "src/a.ts",
      line: 1,
      title: "Finding",
      body: "Body",
      confidence: 1,
      verdict: "real",
    };
    db.startRun({ id: "historical", repo: key, mode: "branch" });
    db.retainOutcome(key, finding, "open");
    db.appendOutputEvent({
      type: "run.started",
      ts: new Date().toISOString(),
      run_id: "historical",
      mode: "branch",
      repo: key,
      head_sha: "HEAD",
      profile: "standard",
      reason: "fixture",
      plan: {
        chunks: 1,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    db.appendOutputEvent({
      type: "finding.added",
      ts: new Date().toISOString(),
      run_id: "historical",
      finding,
    });
    await runTuiCommand({
      state: db,
      config,
      repoPaths,
      learningOwners,
      runId: "historical",
      theme: {} as Theme,
      themePicker: {} as ThemePicker,
      runApp: async ({ callbacks }) => {
        expect((await callbacks.onFetchFindingDetail?.(finding))?.excerpt?.text).toContain(
          "root-relative evidence",
        );
        if (!callbacks.onTriage || !callbacks.onLearnings) throw new Error("missing actions");
        const listed = await callbacks.onLearnings.loadLearnings({ repo: key, runId: "historical" });
        expect(listed.learnings.map(({ learning }) => learning.statement)).toEqual(["Historical decision"]);
        const sourceBefore = await Bun.file(owner.path).text();
        const historical = listed.learnings[0];
        if (!historical) throw new Error("missing historical learning");
        const promotion = await callbacks.onLearnings.previewPromotion({
          repo: key,
          runId: "historical",
          id: historical.learning.id,
        });
        expect(promotion.diff).toContain(join(root, ".revu.yaml"));
        expect(promotion.diff).toContain("src/a.ts");
        expect(
          (
            await callbacks.onLearnings.applyPromotion({
              repo: key,
              runId: "historical",
              id: historical.learning.id,
            })
          ).status,
        ).toBe("committed");
        expect(await Bun.file(join(root, ".revu.yaml")).text()).toContain("path: src/a.ts");
        expect(await Bun.file(join(subdir, ".revu.yaml")).exists()).toBe(false);
        expect(await Bun.file(owner.path).text()).toBe(sourceBefore);
        const ref = { runId: "historical", id: "f" };
        const loaded = await callbacks.onTriage.loadTriage(ref);
        expect(
          (
            await callbacks.onTriage.applyTriage({
              finding: ref,
              outcome: "rejected",
              expectedRevision: loaded.revision,
              proposal: {
                reason: "intentional",
                candidate: { kind: "preference", statement: "Legacy rejection" },
              },
            })
          ).status,
        ).toBe("committed");
        const item = (
          await callbacks.onLearnings.loadLearnings({ repo: key, runId: "historical" })
        ).learnings.find(({ learning }) => learning.statement === "Legacy rejection");
        if (!item) throw new Error("missing legacy learning");
        expect(
          (
            await callbacks.onLearnings.editLearning({
              repo: key,
              runId: "historical",
              id: item.learning.id,
              expectedRecordHash: item.recordHash,
              statement: "Edited legacy",
              scope: "repo",
              pattern: "**",
            })
          ).status,
        ).toBe("committed");
        const edited = (
          await callbacks.onLearnings.loadLearnings({ repo: key, runId: "historical" })
        ).learnings.find(({ learning }) => learning.id === item.learning.id);
        if (!edited) throw new Error("missing edited learning");
        expect(
          (
            await callbacks.onLearnings.removeLearning({
              repo: key,
              runId: "historical",
              id: item.learning.id,
              expectedRecordHash: edited.recordHash,
              expectedSourceThread: edited.learning.source.thread,
            })
          ).status,
        ).toBe("committed");
      },
    });
    expect((await owner.list()).map((learning) => learning.statement)).toEqual(["Historical decision"]);
    expect(await Bun.file(wrong.path).text()).toBe(before);
    expect(await LearningStore.forRepo("user", key, root).list()).toEqual([]);
  } finally {
    db.close();
    await rm(repo, { recursive: true, force: true });
  }
});
test("TUI keeps legacy, PR and scan repo-mode learning ownership at the selected path", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-learning-mode-boundary-"));
  const db = await StateDb.open(":memory:");
  try {
    const subdir = join(repo, "src");
    await mkdir(subdir);
    expect(Bun.spawnSync(["git", "init"], { cwd: repo }).exitCode).toBe(0);
    const rootKey = await safeRepoKey(repo);
    const legacyKey = await safeRepoKey(subdir);
    const config = ConfigSchema.parse({
      repos: [{ path: subdir, learnings: "repo" }],
      hindsight: { enabled: false },
    });
    const finding: Finding = {
      id: "f",
      fingerprint: "d".repeat(40),
      source: "correctness",
      kind: "bug",
      severity: "high",
      file: "a.ts",
      line: 1,
      title: "Finding",
      body: "Body",
      confidence: 1,
      verdict: "real",
    };
    for (const [mode, key] of [
      ["branch", legacyKey],
      ["pr", rootKey],
      ["scan", rootKey],
    ] as const) {
      const runId = `boundary-${mode}`;
      db.startRun({ id: runId, repo: key, mode });
      db.retainOutcome(key, finding, "open");
      db.appendOutputEvent({ type: "finding.added", ts: new Date().toISOString(), run_id: runId, finding });
      await runReviewWithTui({
        state: db,
        config,
        repoPaths: { [key]: subdir, [subdir]: subdir },
        runId,
        theme: {} as Theme,
        themePicker: {} as ThemePicker,
        review: async () => undefined,
        runApp: async ({ callbacks }) => {
          if (!callbacks.onTriage || !callbacks.onLearnings) throw new Error("missing actions");
          const ref = { runId, id: "f" };
          const loaded = await callbacks.onTriage.loadTriage(ref);
          expect(
            (
              await callbacks.onTriage.applyTriage({
                finding: ref,
                outcome: "rejected",
                expectedRevision: loaded.revision,
                proposal: { reason: "intentional", candidate: { kind: "preference", statement: runId } },
              })
            ).status,
          ).toBe("committed");
          expect(
            (await callbacks.onLearnings.loadLearnings({ repo: key, runId })).learnings.some(
              ({ learning }) => learning.statement === runId,
            ),
          ).toBe(true);
        },
      });
    }
    expect(await LearningStore.forRepo("repo", rootKey, repo).list()).toEqual([]);
    const records = await LearningStore.forRepo("repo", legacyKey, subdir).list();
    expect(records).toHaveLength(3);
    expect(records.every((record) => record.source.origin === "tui")).toBe(true);
  } finally {
    db.close();
    await rm(repo, { recursive: true, force: true });
  }
});
for (const launch of ["dashboard", "live"] as const)
  for (const policy of ["configured", "yaml"] as const)
    test(`root-only ${policy} nested ${launch} TUI shares canonical triage and learning storage`, async () => {
      const repo = await mkdtemp(join(tmpdir(), "revu-repo-canonical-"));
      const db = await StateDb.open(":memory:");
      try {
        await mkdir(join(repo, "src"));
        await writeFile(join(repo, "src/a.ts"), "export const a = 1;");
        for (const args of [
          ["init"],
          ["config", "user.email", "test@example.com"],
          ["config", "user.name", "Test"],
          ["add", "."],
          ["commit", "-m", "fixture"],
        ])
          expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
        if (launch === "live")
          expect(
            Bun.spawnSync(["git", "remote", "add", "origin", "git@github.com:owner/nested-learning.git"], {
              cwd: repo,
            }).exitCode,
          ).toBe(0);
        const root = await realpath(repo);
        const subdir = join(root, "src");
        const key = await safeRepoKey(root);
        const config = ConfigSchema.parse({
          repos:
            policy === "configured"
              ? [
                  { path: root, learnings: "repo" },
                  { path: subdir, learnings: "user" },
                ]
              : [],
          hindsight: { enabled: false },
          review: { reviewers: ["guidelines"] },
          checks: { secrets: false, config_syntax: false },
        });
        if (policy === "yaml") await writeFile(join(root, ".revu.yaml"), "revu:\n  learnings: repo\n");
        const primary = LearningStore.forRepo("repo", key, root);
        const sibling = LearningStore.forRepo("repo", key, subdir);
        for (const [store, statement] of [
          [primary, "Root decision"],
          [sibling, "Subdirectory decision"],
        ] as const)
          await store.addLearning({
            kind: "preference",
            scope: "repo",
            pattern: "**",
            statement,
            source: { pr: 0, thread: statement, author: "owner" },
          });
        const review = async (invocation: string, runId: string, learningStore?: LearningStore) => {
          const prompts: string[] = [];
          await runLocalReview({
            mode: "branch",
            repo: invocation,
            config,
            state: db,
            runId,
            noCache: true,
            force: true,
            ...(learningStore ? { learningStore } : {}),
            preparedInput: {
              repo: root,
              cwd: root,
              mode: "branch",
              base_sha: "HEAD",
              head_sha: "HEAD",
              changed_files: ["src/a.ts"],
              hunks: [
                {
                  file: "src/a.ts",
                  new_start: 1,
                  new_lines: 1,
                  added_lines: [1],
                  text: "@@ -0,0 +1 @@\n+export const a = 1;",
                },
              ],
              cleanup: async () => undefined,
            },
            context: {
              name: "fake",
              toolHints: () => "",
              riskReport: async () => ({ status: "ok", summary: "", entries: [] }),
              excerpt: async () => "",
              check: async () => ({ ok: true, detail: "ok" }),
            },
            runner: {
              name: "fake",
              check: async () => ({ ok: true, detail: "ok" }),
              run: async (opts) => {
                prompts.push(opts.prompt);
                return {
                  text: "[]",
                  tokens_est: 0,
                  steps: 0,
                  usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
                };
              },
            },
          });
          return prompts.join("\n");
        };
        for (const [invocation, id] of [
          [root, "root"],
          [subdir, "subdir"],
        ] as const) {
          const prompt = await review(invocation, id);
          expect(prompt).toContain("Root decision");
          expect(prompt).not.toContain("Subdirectory decision");
          expect(db.getRun(id)?.repo).toBe(key);
        }
        const finding: Finding = {
          id: "f",
          fingerprint: "c".repeat(40),
          source: "correctness",
          kind: "bug",
          severity: "high",
          file: "src/a.ts",
          line: 1,
          title: "Finding",
          body: "Body",
          confidence: 1,
          verdict: "real",
        };
        db.retainOutcome(key, finding, "open");
        db.appendOutputEvent({
          type: "finding.added",
          ts: new Date().toISOString(),
          run_id: "subdir",
          finding,
        });
        const siblingBefore = await Bun.file(sibling.path).text();
        const runId = launch === "live" ? "live" : "subdir";
        let ready: Promise<unknown> = Promise.resolve();
        const repoPaths =
          launch === "live"
            ? await canonicalRepoPaths([...config.repos.map((item) => item.path), subdir])
            : await dashboardRepoPaths(config, root);
        if (launch === "live") expect(repoPaths[key]).toBe(subdir);
        const options = {
          state: db,
          config,
          repo: key,
          repoPaths,
          runId,
          theme: {} as Theme,
          themePicker: {} as ThemePicker,
          runApp: async ({ callbacks }: import("../src/tui/app.ts").TuiAppOptions) => {
            await ready;
            const ref = { runId, id: "f" };
            if (!callbacks.onTriage || !callbacks.onLearnings) throw new Error("missing action callbacks");
            const loaded = await callbacks.onTriage.loadTriage(ref);
            const receipt = await callbacks.onTriage.applyTriage({
              finding: ref,
              outcome: "rejected",
              expectedRevision: loaded.revision,
              proposal: {
                reason: "intentional",
                candidate: { kind: "preference", statement: "Dashboard decision" },
              },
            });
            expect(receipt.status).toBe("committed");
            expect(await review(root, "canonical-after-reject")).toContain("Dashboard decision");
            const listed = await callbacks.onLearnings.loadLearnings({ repo: key, runId });
            const item = listed.learnings.find(({ learning }) => learning.statement === "Dashboard decision");
            if (!item) throw new Error("missing triage learning");
            expect(
              (
                await callbacks.onLearnings.editLearning({
                  repo: key,
                  runId,
                  id: item.learning.id,
                  expectedRecordHash: item.recordHash,
                  statement: "Edited decision",
                  scope: item.learning.scope,
                  pattern: item.learning.pattern,
                })
              ).status,
            ).toBe("committed");
            const preview = await callbacks.onLearnings.previewPromotion({
              repo: key,
              runId,
              id: item.learning.id,
            });
            expect(preview.diff).toContain("Edited decision");
            expect(preview.diff).toContain(join(root, ".revu.yaml"));
            expect(
              (await callbacks.onLearnings.applyPromotion({ repo: key, runId, id: item.learning.id })).status,
            ).toBe("committed");
            const afterEdit = (
              await callbacks.onLearnings.loadLearnings({ repo: key, runId })
            ).learnings.find(({ learning }) => learning.id === item.learning.id);
            if (!afterEdit) throw new Error("missing edited learning");
            expect(
              (
                await callbacks.onLearnings.removeLearning({
                  repo: key,
                  runId,
                  id: item.learning.id,
                  expectedRecordHash: afterEdit.recordHash,
                  expectedSourceThread: afterEdit.learning.source.thread,
                })
              ).status,
            ).toBe("committed");
            expect((await primary.list()).some((learning) => learning.id === item.learning.id)).toBe(false);
          },
        };
        if (launch === "live") {
          await runReviewWithTui({
            ...options,
            review: () => {
              ready = review(subdir, runId).then(() => {
                db.retainOutcome(key, finding, "open");
                db.appendOutputEvent({
                  type: "finding.added",
                  ts: new Date().toISOString(),
                  run_id: runId,
                  finding,
                });
              });
              return ready;
            },
          });
        } else await runTuiCommand(options);
        expect(await review(subdir, "after-triage")).toContain("Edited decision");
        expect(await Bun.file(sibling.path).text()).toBe(siblingBefore);
        const injected = await review(subdir, "injected", sibling);
        expect(injected).toContain("Subdirectory decision");
        expect(injected).not.toContain("Root decision");
      } finally {
        db.close();
        await rm(repo, { recursive: true, force: true });
      }
    });
test("unborn HEAD staged review ignores unavailable legacy directory listing", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-unborn-legacy-"));
  const db = await StateDb.open(":memory:");
  try {
    await writeFile(join(repo, "a.ts"), "export const a = 1;\n");
    for (const args of [["init"], ["add", "."]]) {
      expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
    }
    expect(await legacyReviewDirectories(await realpath(repo))).toEqual([]);
    await runLocalReview({
      mode: "staged",
      repo,
      state: db,
      runId: "unborn",
      noCache: true,
      // The public input adapter independently requires HEAD; isolate legacy recovery with staged input.
      preparedInput: {
        repo,
        cwd: repo,
        mode: "staged",
        base_sha: "unborn",
        head_sha: "unborn",
        changed_files: [],
        hunks: [],
        cleanup: async () => undefined,
      },
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { reviewers: ["guidelines"] },
        checks: { secrets: false, config_syntax: false },
      }),
      context: {
        name: "fake",
        toolHints: () => "",
        riskReport: async () => ({ status: "ok", summary: "", entries: [] }),
        excerpt: async () => "",
        check: async () => ({ ok: true, detail: "ok" }),
      },
      runner: {
        name: "fake",
        check: async () => ({ ok: true, detail: "ok" }),
        run: async () => ({
          text: "[]",
          tokens_est: 0,
          steps: 0,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        }),
      },
    });
    expect(db.getRun("unborn")?.status).toBe("completed");
  } finally {
    db.close();
    await rm(repo, { recursive: true, force: true });
  }
});

test("repo learning mode neither reads sibling stores nor routes hit writes to them", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-repo-learning-boundary-"));
  try {
    await mkdir(join(repo, "sibling"));
    await writeFile(join(repo, "sibling/a"), "tracked");
    for (const args of [
      ["init"],
      ["config", "user.email", "test@example.com"],
      ["config", "user.name", "Test"],
      ["add", "."],
      ["commit", "-m", "fixture"],
    ])
      expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
    const root = await realpath(repo);
    const key = await safeRepoKey(root);
    const sibling = LearningStore.forRepo("repo", "local/legacy", join(root, "sibling"));
    await sibling.addLearning({
      kind: "preference",
      scope: "repo",
      pattern: "**",
      statement: "Sibling must stay private",
      source: { pr: 0, thread: "sibling", author: "owner" },
    });
    const before = await Bun.file(sibling.path).text();
    const memory = buildMemoryProvider(ConfigSchema.parse({}), key, root, { learnings: "repo" });
    const view = await withLegacyLocalLearnings(memory, root, root, "repo");
    expect(view).toBe(memory);
    expect(await view.listLearnings(key)).toEqual([]);
    expect(await view.matchLearnings(key, ["sibling/a"])).toEqual([]);
    await view.recordHit(key, "L-9999");
    expect(await Bun.file(sibling.path).text()).toBe(before);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("legacy projection and hit routing remain stable when stores change between list and match", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-learning-routes-"));
  try {
    for (const name of ["a", "b"]) {
      await mkdir(join(repo, name));
      await writeFile(join(repo, name, "file"), "tracked");
    }
    for (const args of [
      ["init"],
      ["config", "user.email", "test@example.com"],
      ["config", "user.name", "Test"],
      ["add", "."],
      ["commit", "-m", "fixture"],
    ])
      expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
    const root = await realpath(repo);
    const key = await safeRepoKey(root);
    const a = LearningStore.forRepo("user", await safeRepoKey(join(root, "a")), root);
    const b = LearningStore.forRepo("user", await safeRepoKey(join(root, "b")), root);
    for (const [store, statement] of [
      [a, "Original A"],
      [b, "Original B"],
    ] as const)
      await store.addLearning({
        kind: "preference",
        scope: "repo",
        pattern: "**",
        statement,
        source: { pr: 0, thread: statement, author: "owner" },
      });
    const view = await withLegacyLocalLearnings(
      buildMemoryProvider(ConfigSchema.parse({}), key, root),
      root,
      root,
      "user",
    );
    const initial = await view.listLearnings(key);
    const originalA = initial.find((item) => item.statement === "Original A");
    if (!originalA) throw new Error("missing original A");
    await a.remove("L-0001");
    expect(await view.matchLearnings(key, ["a/file"])).toEqual(
      [...initial].sort((a, b) => a.id.localeCompare(b.id)),
    );
    await view.recordHit(key, originalA.id);
    expect((await b.list())[0]?.hits).toBe(0);
    expect(await a.list()).toEqual([]);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
test("canonical reviews read legacy learnings and later historical triage without migrating ownership", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-learning-compat-"));
  const db = await StateDb.open(":memory:");
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
  const config = ConfigSchema.parse({
    hindsight: { enabled: false },
    checks: { secrets: false, config_syntax: false },
  });
  try {
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src/a.ts"), "export const value = 1;\n");
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("add", ".");
    git("commit", "-m", "fixture");
    const root = await realpath(repo);
    const legacyKey = await safeRepoKey(join(root, "src"));
    const rootKey = await safeRepoKey(root);
    const legacy = LearningStore.forRepo("user", legacyKey, root);
    const primary = LearningStore.forRepo("user", rootKey, root);
    await legacy.addLearning({
      kind: "preference",
      scope: "repo",
      pattern: "**",
      statement: "Existing legacy decision",
      source: { pr: 0, thread: "old", author: "owner" },
    });
    await primary.addLearning({
      kind: "preference",
      scope: "repo",
      pattern: "**",
      statement: "Canonical decision",
      source: { pr: 0, thread: "root", author: "owner" },
    });
    const review = async (runId: string) => {
      const prompts: string[] = [];
      await runLocalReview({
        mode: "branch",
        repo: root,
        config,
        state: db,
        runId,
        noCache: true,
        force: true,
        preparedInput: {
          repo: root,
          cwd: root,
          mode: "branch",
          base_sha: "HEAD",
          head_sha: "HEAD",
          changed_files: ["src/a.ts"],
          hunks: [
            {
              file: "src/a.ts",
              new_start: 1,
              new_lines: 1,
              added_lines: [1],
              text: "@@ -0,0 +1 @@\n+export const value = 1;",
            },
          ],
          cleanup: async () => undefined,
        },
        context: {
          name: "fake",
          toolHints: () => "",
          riskReport: async () => ({ status: "ok", summary: "", entries: [] }),
          excerpt: async () => "",
          check: async () => ({ ok: true, detail: "ok" }),
        },
        runner: {
          name: "fake",
          check: async () => ({ ok: true, detail: "ok" }),
          run: async (options) => {
            prompts.push(options.prompt);
            return {
              text: options.prompt.includes("## Role instructions: correctness")
                ? "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n[]"
                : "[]",
              tokens_est: 0,
              steps: 0,
              usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
            };
          },
        },
      });
      expect(db.getRun(runId)?.repo).toBe(rootKey);
      return prompts.join("\n");
    };
    expect(await review("before")).toContain("Existing legacy decision");
    const finding: Finding = {
      id: "f",
      fingerprint: "a".repeat(40),
      source: "correctness",
      kind: "bug",
      severity: "high",
      file: "src/a.ts",
      line: 1,
      title: "Finding",
      body: "Body",
      confidence: 1,
      verdict: "real",
    };
    db.startRun({ id: "historical", repo: legacyKey, mode: "branch" });
    db.retainOutcome(legacyKey, finding, "open");
    db.appendOutputEvent({
      type: "finding.added",
      ts: new Date().toISOString(),
      run_id: "historical",
      finding,
    });
    const memory = buildMemoryProvider(config, legacyKey, root, undefined, { state: db });
    const receipt = await applyTriage(
      { db, learnings: legacy, repo: legacyKey, cwd: root, memory },
      {
        requestId: "reject",
        sessionId: "session",
        runId: "historical",
        findingId: "f",
        expectedRevision: db.getTuiFinding({ runId: "historical", findingId: "f" })?.outcome_revision ?? 0,
        author: "owner",
        finding,
        outcome: "rejected",
        learning: { kind: "preference", statement: "Historical triage decision" },
      },
    );
    expect(receipt.status).toBe("committed");
    expect(await review("after")).toContain("Historical triage decision");
    const before = await legacy.list();
    const view = await withLegacyLocalLearnings(
      buildMemoryProvider(config, rootKey, root),
      root,
      root,
      "user",
    );
    const projected = await view.listLearnings(rootKey);
    expect(new Set(projected.map((item) => item.id)).size).toBe(projected.length);
    const old = projected.find((item) => item.statement === "Existing legacy decision");
    if (!old) throw new Error("missing legacy learning");
    await view.recordHit(rootKey, old.id);
    expect((await legacy.list())[0]?.hits).toBe((before[0]?.hits ?? 0) + 1);
    expect((await legacy.list()).map((item) => item.source)).toEqual(before.map((item) => item.source));
    expect(await primary.list()).toHaveLength(1);
    expect(db.getRun("historical")?.repo).toBe(legacyKey);
  } finally {
    db.close();
    await rm(repo, { recursive: true, force: true });
  }
});

for (const suffix of [" ", "\n"]) {
  test(`Git root preserves trailing ${JSON.stringify(suffix)}`, async () => {
    const parent = await mkdtemp(join(tmpdir(), "revu-root-whitespace-"));
    const repo = join(parent, `repo${suffix}`);
    try {
      await mkdir(join(repo, "src"), { recursive: true });
      await writeFile(join(repo, "src/a"), "a");
      for (const args of [
        ["init"],
        ["config", "user.email", "test@example.com"],
        ["config", "user.name", "Test"],
        ["add", "."],
        ["commit", "-m", "fixture"],
      ])
        expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
      const root = await realpath(repo);
      expect(await localReviewRoot(join(repo, "src"))).toBe(root);
      expect(await legacyReviewDirectories(root)).toContain(join(root, "src"));
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
}
