import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLearningContext } from "../src/cli/learning-context.ts";
import {
  editLearningCommand,
  learningSummary,
  listLearningsCommand,
  promoteLearningCommand,
  removeLearningCommand,
} from "../src/cli/learnings.ts";
import { runLocalReview, safeRepoKey } from "../src/cli/local.ts";
import { createTriageCallbacks } from "../src/cli/tui-triage.ts";
import { ConfigSchema } from "../src/config.ts";
import { prepareScanInput } from "../src/input/scan.ts";
import { LearningStore } from "../src/memory/learnings.ts";
import { buildMemoryProvider } from "../src/providers.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";

test("CLI explicitly selects nested scan learnings while default access stays canonical", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-cli-scan-owner-"));
  const state = await StateDb.open(":memory:");
  try {
    const root = await realpath(dir);
    const nested = join(root, "src");
    await mkdir(nested);
    await writeFile(join(nested, "a.ts"), "export const a = 1;\n");
    for (const args of [
      ["init"],
      ["config", "user.email", "test@example.com"],
      ["config", "user.name", "Test"],
      ["add", "."],
      ["commit", "-m", "fixture"],
    ])
      expect(Bun.spawnSync(["git", ...args], { cwd: root }).exitCode).toBe(0);
    const config = ConfigSchema.parse({
      repos: [
        { path: root, learnings: "repo" },
        { path: nested, learnings: "repo" },
      ],
      hindsight: { enabled: false },
      review: { reviewers: ["guidelines"] },
      checks: { secrets: false, config_syntax: false },
    });
    await runLocalReview({
      mode: "scan",
      repo: nested,
      // Isolate owner storage from the separate nested scan worktree/input-adapter limitation.
      preparedInput: await prepareScanInput(root),
      config,
      state,
      runId: "nested-scan",
      force: true,
      noCache: true,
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
          text: "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n[]",
          tokens_est: 0,
          steps: 0,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        }),
      },
    });
    const key = await safeRepoKey(nested);
    expect(state.getRun("nested-scan")).toMatchObject({ repo: key, mode: "scan", status: "completed" });
    const scanStore = LearningStore.forRepo("repo", key, nested);
    const finding: Finding = {
      id: "scan-finding",
      fingerprint: "f".repeat(40),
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
    state.retainOutcome(key, finding, "open");
    state.appendOutputEvent({
      type: "finding.added",
      ts: new Date().toISOString(),
      run_id: "nested-scan",
      finding,
    });
    const callbacks = createTriageCallbacks({
      state,
      triage: {
        cwd: nested,
        learnings: scanStore,
        memory: buildMemoryProvider(
          config,
          key,
          nested,
          { learnings: "repo" },
          { learningStore: scanStore, state },
        ),
      },
    });
    const ref = { runId: "nested-scan", id: finding.id };
    const loaded = await callbacks.loadTriage(ref);
    expect(
      (
        await callbacks.applyTriage({
          finding: ref,
          expectedRevision: loaded.revision,
          outcome: "rejected",
          proposal: {
            reason: "intentional",
            candidate: { kind: "preference", statement: "Scan-specific decision" },
          },
        })
      ).status,
    ).toBe("committed");
    const rootStore = LearningStore.forRepo("repo", await safeRepoKey(root), root);
    await rootStore.addLearning({
      kind: "preference",
      scope: "repo",
      pattern: "**",
      statement: "Canonical decision",
      source: { pr: 0, thread: "root", author: "owner" },
    });
    const rootBefore = await Bun.file(rootStore.path).text();
    const configPath = join(root, "config.toml");
    await writeFile(
      configPath,
      `[hindsight]\nenabled = false\n[[repos]]\npath = ${JSON.stringify(root)}\nlearnings = "repo"\n[[repos]]\npath = ${JSON.stringify(nested)}\nlearnings = "repo"\n`,
    );
    const cli = async (...args: string[]) => {
      const child = Bun.spawn(
        [
          process.execPath,
          "run",
          new URL("../src/cli/index.ts", import.meta.url).pathname,
          "--config",
          configPath,
          "learnings",
          ...args,
          "--repo",
          nested,
        ],
        { cwd: root, stdout: "pipe", stderr: "pipe" },
      );
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { out, err, code };
    };
    const ordinary = await cli("list");
    expect(ordinary.code).toBe(0);
    expect(ordinary.out).toContain("Canonical decision");
    expect(ordinary.out).not.toContain("Scan-specific decision");
    const selected = await cli("list", "--scan");
    expect(selected).toMatchObject({ code: 0 });
    expect(selected.out).toContain("Scan-specific decision");
    expect(selected.out).not.toContain("Canonical decision");
    const learning = (await scanStore.list())[0];
    if (!learning) throw new Error("scan learning missing");
    expect(
      (
        await cli(
          "edit",
          learning.id,
          "--scan",
          "--statement",
          "Edited scan",
          "--scope",
          "file",
          "--pattern",
          "src/a.ts",
        )
      ).code,
    ).toBe(0);
    expect((await scanStore.list())[0]?.statement).toBe("Edited scan");
    expect((await cli("promote", learning.id, "--scan", "--yes")).code).toBe(0);
    expect(await Bun.file(join(nested, ".revu.yaml")).text()).toContain("Edited scan");
    expect((await cli("rm", learning.id, "--scan")).code).toBe(0);
    expect(await scanStore.list()).toEqual([]);
    const conflicts = await cli("conflicts", "--scan");
    expect(conflicts.code).toBe(0);
    expect(JSON.parse(conflicts.out)).toMatchObject({ status: "ok", total: 0 });
    expect(await Bun.file(rootStore.path).text()).toBe(rootBefore);
    expect((await cli("list")).out).toContain("Canonical decision");
  } finally {
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});
for (const remote of [false, true])
  for (const policy of ["configured", "yaml"] as const)
    test(`CLI learning commands share root-only ${policy} policy (remote=${remote})`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "revu-cli-learning-context-"));
      try {
        await mkdir(join(dir, "src"));
        expect(Bun.spawnSync(["git", "init"], { cwd: dir }).exitCode).toBe(0);
        if (remote)
          expect(
            Bun.spawnSync(["git", "remote", "add", "origin", "git@github.com:owner/context.git"], {
              cwd: dir,
            }).exitCode,
          ).toBe(0);
        const root = await realpath(dir);
        const nested = join(root, "src");
        const config = ConfigSchema.parse({
          repos:
            policy === "configured"
              ? [
                  { path: root, learnings: "repo" },
                  { path: nested, learnings: "user" },
                ]
              : [],
        });
        if (policy === "yaml") await writeFile(join(root, ".revu.yaml"), "revu:\n  learnings: repo\n");
        const context = await resolveLearningContext({ config, cwd: root });
        const other = await resolveLearningContext({ config, cwd: nested });
        expect(other.repoKey).toBe(context.repoKey);
        expect(other.store.path).toBe(context.store.path);
        expect(other.policyPath).toBe(root);
        expect(other.learningMode).toBe("repo");
        const sibling = LearningStore.forRepo("repo", context.repoKey, nested);
        await sibling.addLearning({
          kind: "preference",
          scope: "repo",
          pattern: "**",
          statement: "Sibling private",
          source: { pr: 0, thread: "sibling", author: "owner" },
        });
        const before = await Bun.file(sibling.path).text();
        const learning = await context.store.addLearning({
          kind: "preference",
          scope: "repo",
          pattern: "**",
          statement: "Canonical learning",
          source: { pr: 0, thread: "root", author: "owner" },
        });
        for (const repo of [root, nested]) {
          const lines: string[] = [];
          await listLearningsCommand({ config, repo, stdout: (text) => lines.push(text) });
          expect(lines.join("\n")).toContain("Canonical learning");
          expect(lines.join("\n")).not.toContain("Sibling private");
          expect(await learningSummary(repo, config)).toMatchObject({
            repoKey: context.repoKey,
            repoPath: root,
            count: 1,
          });
        }
        await editLearningCommand({
          config,
          repo: nested,
          id: learning.id,
          fields: { statement: "Edited canonical", scope: "repo", pattern: "**" },
        });
        expect((await context.store.list())[0]?.statement).toBe("Edited canonical");
        expect(
          (
            await promoteLearningCommand({
              config,
              repo: nested,
              id: learning.id,
              confirm: (preview) => {
                expect(preview.targetPath).toBe(join(root, ".revu.yaml"));
                return true;
              },
            })
          ).exitCode,
        ).toBe(0);
        expect(await Bun.file(join(root, ".revu.yaml")).text()).toContain("Edited canonical");
        await removeLearningCommand({ config, repo: nested, id: learning.id });
        expect(await context.store.list()).toEqual([]);
        expect(await Bun.file(sibling.path).text()).toBe(before);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
