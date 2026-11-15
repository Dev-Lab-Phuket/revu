import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLearningContext } from "../src/cli/learning-context.ts";
import {
  applyLocalLearning,
  parseLearningProposal,
  proposeLocalLearning,
} from "../src/cli/learning-proposal.ts";
import { runLocalReview, safeRepoKey } from "../src/cli/local.ts";
import { ConfigSchema } from "../src/config.ts";
import { StateDb, findingFingerprint } from "../src/state/db.ts";
import type { Finding } from "../src/types.ts";

test.each([
  ["checkout", "src/a.ts"],
  ["checkout", " src/a.ts"],
  ["checkout", "src/a.ts "],
  [" checkout", "src/a.ts"],
  ["checkout ", "src/a.ts"],
  [" checkout", " src/a.ts"],
  ["checkout ", "src/a.ts "],
  [" checkout ", "src/ a.ts "],
])(
  "ordinary local review preserves checkout %j and file %j without widening guidance",
  async (checkout, file) => {
    const parent = await realpath(await mkdtemp(join(tmpdir(), "revu-proposal-review-")));
    const root = join(parent, checkout);
    const db = await StateDb.open(":memory:");
    try {
      await mkdir(join(root, file.slice(0, file.lastIndexOf("/"))), { recursive: true });
      await writeFile(join(root, file), "export const a = 1;\nexport const b = 2;\n");
      const git = (...args: string[]) =>
        expect(Bun.spawnSync(["git", ...args], { cwd: root }).exitCode).toBe(0);
      git("init");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "test@example.com");
      git("add", ".");
      git("commit", "-m", "fixture");
      const key = await safeRepoKey(root);
      const config = ConfigSchema.parse({
        repos: [{ path: root, learnings: "repo" }],
        hindsight: { enabled: false },
        checks: { secrets: false, config_syntax: false },
        review: { profile: "triage" },
      });
      const finding: Finding = {
        id: "11111111-1111-4111-8111-111111111111",
        fingerprint: findingFingerprint({
          repo: key,
          file: file,
          kind: "bug",
          lineText: "export const a = 1;",
        }),
        source: "correctness",
        kind: "bug",
        severity: "medium",
        file: file,
        line: 1,
        title: "A",
        body: "A body",
        confidence: 1,
        verdict: "n/a",
      };
      db.startRun({ id: "original", repo: key, mode: "branch" });
      db.appendOutputEvent({
        type: "run.started",
        run_id: "original",
        ts: new Date().toISOString(),
        repo: key,
        mode: "branch",
        profile: "triage",
        reason: "fixture",
        plan: {
          chunks: 1,
          reviewers: [],
          samples: { correctness: 1, guidelines: 0, security: 0 },
          review_runs: 1,
        },
      });
      db.appendOutputEvent({
        type: "finding.added",
        run_id: "original",
        ts: new Date().toISOString(),
        finding,
      });
      db.finishRun("original", { status: "completed", findings_n: 1 });
      db.appendOutputEvent({
        type: "run.completed",
        run_id: "original",
        ts: new Date().toISOString(),
        status: "completed",
        exit_code: 0,
        stats: { findings_n: 1, chunks_reused: 0 },
      });
      const proposal = await proposeLocalLearning({
        config,
        repo: root,
        state: db,
        runId: "original",
        findingId: finding.id,
        reason: "Intentional guard",
        evidence: "Source and test establish guard",
        statement: "The a constant is intentional",
      });
      const parsed = parseLearningProposal(JSON.parse(JSON.stringify(proposal)));
      expect(parsed.repo).toBe(root);
      expect(parsed.candidate.pattern).toBe(file);
      expect(parsed.digest).toBe(proposal.digest);
      expect(
        (
          await applyLocalLearning({
            config,
            repo: root,
            state: db,
            proposal: parsed,
            confirm: parsed.digest,
          })
        ).status,
      ).toBe("committed");
      const context = await resolveLearningContext({ config, cwd: root });
      const [learning] = await context.store.list();
      if (!learning) throw new Error("confirmed learning was not stored");
      expect(learning).toMatchObject({ kind: "preference", scope: "file", pattern: file });
      expect(await context.store.matchMany([file])).toEqual([learning]);
      for (const other of new Set([file.trim(), "src/a.ts", "src/b.ts", `${file}.bak`, `other/${file}`])) {
        if (other !== file) expect(await context.store.matchMany([other])).toEqual([]);
      }
      expect(JSON.parse(db.readTriageRequest(`cli:${parsed.digest}`)?.request_json ?? "null")).toMatchObject({
        origin: "cli",
        request: { learning: { pattern: file }, retention: "local-only" },
      });
      const prompts: string[] = [];
      const result = await runLocalReview({
        mode: "branch",
        repo: root,
        config,
        state: db,
        runId: "subsequent",
        noCache: true,
        force: true,
        preparedInput: {
          repo: root,
          cwd: root,
          mode: "branch",
          base_sha: "HEAD",
          head_sha: "HEAD",
          changed_files: [file],
          hunks: [
            {
              file: file,
              new_start: 1,
              new_lines: 2,
              added_lines: [1, 2],
              text: "@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;",
            },
          ],
          cleanup: async () => {},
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
              text:
                "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n" +
                JSON.stringify([
                  finding,
                  {
                    ...finding,
                    id: "22222222-2222-4222-8222-222222222222",
                    line: 2,
                    title: "Different defect",
                    body: "Different defect body",
                    fingerprint: undefined,
                  },
                ]),
              tokens_est: 0,
              steps: 0,
              usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
            };
          },
        },
      });
      expect(prompts.join("\n")).toContain("The a constant is intentional");
      expect(db.getRun("subsequent")?.status).toBe("completed");
      expect(result.exitCode).toBe(0);
      expect(result.findings).toBe(1);
      expect(prompts).toHaveLength(1); // Triage runs correctness only; no verifier or repair.
      expect(db.getRun("subsequent")).toMatchObject({ successful: 1, failed: 0 });
      const emitted = db
        .listOutputEvents("subsequent", { limit: 1000 })
        .map((row) => row.event)
        .filter((event) => event.type === "finding.added");
      expect(emitted.map((event) => (event.type === "finding.added" ? event.finding.title : ""))).toEqual([
        "Different defect",
      ]);
    } finally {
      db.close();
      await rm(parent, { recursive: true, force: true });
    }
  },
);
