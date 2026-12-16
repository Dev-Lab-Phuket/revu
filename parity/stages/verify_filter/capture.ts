import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function capture({ load }: { load: (path: string) => Promise<any> }) {
  const [verify, filter] = await Promise.all([load("stages/verify.ts"), load("stages/filter.ts")]);
  // Read only source seeded in the shared capture harness' disposable cwd.
  const cwd = join(process.cwd(), "verify-fixture");
  await mkdir(cwd);
  await writeFile(join(cwd, "a.rs"), "one\ntwo\nthree\n");
  const input = { mode: "branch", repo: "fixture/revu", cwd, base_sha: "a".repeat(40), head_sha: "b".repeat(40), changed_files: ["a.rs"], hunks: [] };
  const finding = (id: string, line: number) => ({ id, source: "correctness", kind: "bug", severity: "medium", file: "a.rs", line, title: "Issue", body: "Evidence", verdict: "n/a", confidence: 0.9 });
  const findings = [finding("false", 1), finding("unsure", 2), finding("changed", 3)];
  const model = "fixture/model";
  const verdicts = [
    { id: "false", verdict: "false", line: 1, reason: "fixed evidence" },
    { id: "unsure", verdict: "unsure", line: 2, reason: "fixed evidence" },
    { id: "changed", verdict: "real", line: 1, reason: "fixed evidence" },
  ];
  const replies = ["[]", JSON.stringify(verdicts)];
  const calls = [];
  const runner = { async run(options: any) {
    calls.push({ model: options.model, agent: options.agent, prompt: options.prompt });
    return { text: replies.shift(), tokens_est: 3, steps: 1, usageComplete: true, usage: { input: 2, output: 1, cache_read: 0, cache_write: 0, reasoning: 0, turns: 1 } };
  } };
  const result = await verify.runVerifyStage(input, findings, runner, model, {}, { captureDispositions: true, maxParallel: 1 });
  const filtered = await filter.filterFindings({ repoKey: input.repo, cwd, findings: result.findings,
    posted: new Set(), nitpicks: false, maxInline: 0, inDiff: (f: any) => f.id !== "unsure" });
  return { model, findings, verdicts, taskId: verify.verifyTaskId(model, findings.map((f) => f.id)),
    verifierPromptDigest: verify.verifierPromptDigest(), calls, result, filtered };
}
