import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GitNexusContextProvider } from "../src/context/gitnexus.ts";
import { prepareGitNexusSnapshot } from "../src/context/gitnexus-snapshot.ts";
import { runSnapshotProcess } from "../src/context/gitnexus-snapshot-process.ts";
import { BudgetMeter } from "../src/tools/budget.ts";
import { EvidenceRecorder } from "../src/tools/evidence.ts";
import { gitnexusContext, gitnexusImpact } from "../src/tools/gitnexus.ts";
import type { ReviewInput } from "../src/types.ts";

test.skipIf(process.env.REVU_LIVE_GITNEXUS_SNAPSHOT !== "1")(
  "installed exact-head snapshot acceptance",
  async () => {
    const started = Date.now();
    const root = await realpath(await mkdtemp(join(tmpdir(), "revu-gitnexus-live-")));
    const primary = join(root, "primary");
    const reviewer = join(root, "reviewer");
    const report: Record<string, unknown> = { root };
    let prepared: Awaited<ReturnType<typeof prepareGitNexusSnapshot>> | undefined;
    let graph = "";
    let storage = "";
    let registry = "";
    const sharedRegistry = Bun.env.GITNEXUS_HOME
      ? join(Bun.env.GITNEXUS_HOME, "registry.json")
      : join(Bun.env.HOME ?? root, ".gitnexus/registry.json");
    const fingerprint = async () => {
      try {
        return createHash("sha256")
          .update(await readFile(sharedRegistry))
          .digest("hex");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
        throw error;
      }
    };
    const sharedBefore = await fingerprint();
    // Compare only fingerprints; registry contents are never logged.
    const env = {
      PATH: Bun.env.PATH,
      HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    };
    const git = async (...args: string[]) => {
      const result = await runSnapshotProcess({
        argv: ["git", ...args],
        cwd: primary,
        env,
        deadlineAt: Date.now() + 5000,
        maxOutputBytes: 100000,
      });
      if (result.exitCode) throw Error(result.stderr);
      return result.stdout.trim();
    };
    try {
      await mkdir(primary);
      await git("init", "-q");
      await mkdir(join(primary, "src"));
      await mkdir(join(primary, ".gitnexus"));
      const launcher = "throw Error('never execute tracked launcher');";
      await writeFile(join(primary, ".gitnexus/run.cjs"), launcher);
      await writeFile(join(primary, "src/math.js"), "export function increment(value) { return value + 1; }");
      await writeFile(
        join(primary, "src/caller.js"),
        "import { increment } from './math.js'; export function calculate(value) { return increment(value); }",
      );
      await git("add", ".");
      await git("commit", "-qm", "B");
      const base = await git("rev-parse", "HEAD");
      await writeFile(join(primary, "src/math.js"), "export function increment(value) { return value + 2; }");
      await symlink("math.js", join(primary, "src/alias.js"));
      await writeFile(
        join(primary, ".gitignore"),
        "!benchmark-results.txt\ncmd/dist/*\n!cmd/dist/.gitkeep\nmemory/sessions/*\n!memory/sessions/README.md\nmemory/agents/*\n!memory/agents/README.md\n",
      );
      await mkdir(join(primary, "vendor/sub"), { recursive: true });
      await git("update-index", "--add", "--cacheinfo", `160000,${base},vendor/sub`);
      await git("add", ".");
      await git("commit", "-qm", "H");
      const head = await git("rev-parse", "HEAD");
      const tree = await git("rev-parse", "HEAD^{tree}");
      await git("worktree", "add", "--detach", reviewer, head);
      await git("checkout", "--detach", base);
      await writeFile(join(primary, ".gitnexus/shared-index-sentinel"), "unchanged B graph state");
      const snapshot = async () =>
        JSON.stringify([
          await git("rev-parse", "HEAD"),
          await git("status", "--porcelain"),
          await readFile(join(primary, "src/math.js"), "utf8"),
          await readFile(join(primary, ".gitnexus/run.cjs"), "utf8"),
          await readFile(join(primary, ".gitnexus/shared-index-sentinel"), "utf8"),
        ]);
      const before = await snapshot();
      const input: ReviewInput = {
        repo: primary,
        cwd: reviewer,
        mode: "pr",
        base_sha: base,
        head_sha: head,
        changed_files: ["src/math.js"],
        hunks: [],
      };
      report.expected = { base, head, tree, symbol: "increment", caller: "calculate", fanIn: 1 };
      const prepStart = Date.now();
      prepared = await prepareGitNexusSnapshot(input, {
        process: async (command) => {
          if (command.argv.includes("analyze")) {
            graph = command.cwd;
            storage = String(command.env.GITNEXUS_STORAGE_PATH);
            registry = String(command.env.GITNEXUS_HOME);
            report.analyzer = {
              argv: command.argv,
              home: command.env.HOME,
              registry: command.env.GITNEXUS_HOME,
              extensions: command.env.GITNEXUS_LBUG_EXTENSION_INSTALL,
            };
          }
          const result = await runSnapshotProcess(command);
          if (result.exitCode) report.failedCommand = { argv: command.argv, ...result };
          return result;
        },
      });
      report.preparation = { ...prepared, elapsedMs: Date.now() - prepStart };
      expect(prepared.status).toBe("ready");
      if (prepared.status !== "ready") throw Error(JSON.stringify(prepared));
      const binding = prepared.binding;
      report.identity = binding.identity;
      report.ingestion = binding.ingestion;
      expect(binding.ingestion.files).not.toContain("src/alias.js");
      expect(binding.ingestion.files).not.toContain("vendor/sub");
      for (const path of ["src/alias.js", "vendor/sub"])
        await expect(lstat(join(graph, path))).rejects.toMatchObject({ code: "ENOENT" });
      expect(binding.isUsable()).toBe(true);
      expect(binding.identity.headSha).toBe(head);
      expect(binding.identity.treeOid).toBe(tree);
      report.discovery = await binding.withSession(async (call) => call("detect_changes", {}), {
        timeoutMs: 45000,
        maxOutputBytes: 1000000,
      });
      expect(JSON.stringify(report.discovery)).toContain("increment");
      const provider = new GitNexusContextProvider({ prSnapshot: prepared, timeoutMs: 45000 });
      const risk = await provider.riskReport(input);
      report.risk = risk;
      expect(risk.entries.some((entry) => entry.symbol.includes("increment") && entry.fan_in === 1)).toBe(
        true,
      );
      report.callerEvidence = await provider.callerEvidence(input, ["src/math.js"], {
        maxSymbols: 8,
        maxSitesPerSymbol: 8,
        maxBytes: 16000,
      });
      const ctx = {
        root: reviewer,
        budget: new BudgetMeter(10),
        evidence: new EvidenceRecorder(),
        ignore: [],
        gitnexus: { launcher: "/must-not-run", cwd: reviewer, repo: primary, binding },
      };
      const impact = await gitnexusImpact.run(
        { symbol: "increment", file: "src/math.js", direction: "upstream", depth: 2 },
        ctx,
      );
      const context = await gitnexusContext.run({ name: "increment", file: "src/math.js" }, ctx);
      report.impact = impact;
      report.context = context;
      report.rawImpact = await binding.withSession(
        async (call) =>
          call("impact", {
            target: "increment",
            file_path: "src/math.js",
            direction: "upstream",
            maxDepth: 1,
            summaryOnly: true,
          }),
        { timeoutMs: 45000, maxOutputBytes: 1000000 },
      );
      report.rawFullImpact = await binding.withSession(
        async (call) =>
          call("impact", {
            target_uid: "Function:src/math.js:increment",
            direction: "upstream",
            mode: "callgraph",
            relationTypes: ["CALLS"],
            includeTests: false,
            maxDepth: 3,
            limit: 100,
          }),
        { timeoutMs: 45000, maxOutputBytes: 1000000 },
      );
      report.adaptersCompleted = impact.ok && context.ok;
      expect(await readFile(join(graph, ".gitnexus/run.cjs"), "utf8")).toBe(launcher);
      expect(await snapshot()).toBe(before);
      report.primaryUnchanged = true;
      expect(risk.status).toBe("ok");
      const changedLinkRisk = await provider.riskReport({
        ...input,
        changed_files: ["src/math.js", "src/alias.js"],
      });
      expect(changedLinkRisk.status).toBe("partial");
      expect(changedLinkRisk.notes?.join("\n")).toContain("ingestion incomplete/unknown: src/alias.js");
      expect(impact.ok).toBe(true);
      expect(context.ok).toBe(true);
      if (!impact.ok || !("result" in impact) || !context.ok || !("result" in context))
        throw Error("reviewer adapters unavailable");
      expect(JSON.parse(impact.result)).toMatchObject({
        epistemic: "exact",
        summary: { direct: 1 },
        target: { id: "Function:src/math.js:increment" },
      });
      expect(JSON.parse(context.result)).toMatchObject({
        status: "found",
        symbol: { uid: "Function:src/math.js:increment", startLine: 1, endLine: 1 },
        incoming: { calls: [{ uid: "Function:src/caller.js:calculate", filePath: "src/caller.js" }] },
      });
      expect(JSON.stringify(context)).toContain("increment");
    } finally {
      if (prepared?.status === "ready") {
        report.disposal = await prepared.binding.dispose();
        expect(report.disposal).toEqual([]);
      }
      if (graph) {
        const exists = async (path: string) => {
          try {
            await lstat(path);
            return true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
          }
        };
        report.privateRemoved = {
          root: !(await exists(dirname(graph))),
          graph: !(await exists(graph)),
          storage: !(await exists(storage)),
          registry: !(await exists(registry)),
        };
        expect(report.privateRemoved).toEqual({ root: true, graph: true, storage: true, registry: true });
        report.graphRemoved = true;
        expect(report.graphRemoved).toBe(true);
      }
      report.sharedRegistryUnchanged = (await fingerprint()) === sharedBefore;
      expect(report.sharedRegistryUnchanged).toBe(true);
      await rm(root, { recursive: true, force: true });
      report.fixtureRemoved = true;
      report.elapsedMs = Date.now() - started;
      console.log(`GITNEXUS_LIVE_ACCEPTANCE ${JSON.stringify(report)}`);
    }
  },
  180000,
);
