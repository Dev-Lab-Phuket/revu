import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const promptNames = [
  "correctness", "docs-contract", "documentation-inventory", "documentation-inventory-retry",
  "finding-schema", "gate", "guidelines", "input-pack", "maintainability", "producer-consumer",
  "review-repair", "security", "security-lens", "verify-batch", "verify-equivalence", "verify-retry", "walkthrough",
];

export async function capture({ reference, load }: { reference: string; load: (path: string) => Promise<any> }) {
  const [pack, gate, verify, staticStage, walkthrough] = await Promise.all([
    load("input/pack.ts"), load("stages/gate.ts"), load("stages/verify.ts"),
    load("stages/static.ts"), load("stages/walkthrough.ts"),
  ]);
  const prompts = Object.fromEntries(await Promise.all(promptNames.map(async (name) => {
    const bytes = await readFile(join(reference, "prompts", `${name}.md`));
    return [name, createHash("sha256").update(bytes).digest("hex")];
  })));
  const path = "src/example.ts";
  const hunk = { file: path, old_start: 1, old_lines: 1, new_start: 1, new_lines: 1,
    text: "@@ -1 +1 @@\n-export const count = 1;\n+export const count = 2;", added_lines: [1], removed_lines: [1] };
  const input = { mode: "branch", repo: "fixture/revu", cwd: "/fixture/revu", base_sha: "a".repeat(40),
    head_sha: "b".repeat(40), changed_files: [path], hunks: [hunk] };
  const staticResults = [
    { tool: "eslint", status: "skipped", detail: "configured detail", findings: [] },
    { tool: "config-syntax", status: "failed", detail: "fixture coverage gap", findings: [], builtin: true },
  ];
  const prepared = pack.prepareInputPack(input, new Map(), { staticResults });
  const packText = prepared.render();
  const signature = "synthetic-signature";
  const gateFiles = gate.gateFiles({ paths: [path], hunks: [hunk], classifications: { [path]: "source" },
    blobs: new Map([[path, "c".repeat(40)]]), risk: [], rules: new Map() });
  if (gateFiles.length !== 1) throw new Error("expected one gate file");
  const task = { model: "fixture/model", findingIds: ["finding-b", "finding-a"] };
  const walkthroughText = '```json\n{"rows":[{"path":"src/example.ts","change":"Count increases","reason":"Use the new default"}]}\n```';
  const walkthroughRows = walkthrough.parseWalkthrough(walkthroughText, input);
  if (!walkthroughRows?.length) throw new Error("expected a walkthrough row");
  return {
    prompts,
    pack: { input, prefix: prepared.prefix, text: packText, promptDigest: pack.inputPackPromptDigest(),
      textDigest: pack.promptDigest(packText) },
    gate: { signature, promptHash: gate.gatePromptHash(await gate.gatePrompt(), signature), files: gateFiles },
    task: { ...task, id: verify.verifyTaskId(task.model, task.findingIds) },
    static: { results: staticResults, projection: staticStage.projectStaticChecks(staticResults) },
    walkthrough: { text: walkthroughText, rows: walkthroughRows },
  };
}
