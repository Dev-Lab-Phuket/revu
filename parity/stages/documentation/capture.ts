import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [reference, output] = process.argv.slice(2);
const revision = "9edfdfb73dab85e739a73b6014fbc1b9e6d36574";
if (execFileSync("git", ["-C", reference, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== revision) throw new Error("wrong reference revision");
globalThis.fetch = async () => { throw new Error("network disabled"); };
const { runDocumentationInventory, qualifyDocumentation, documentationPolicyDigest } =
  await import(pathToFileURL(join(reference, "src/stages/documentation.ts")).href);
const contributors = Array.from({length: 8}, (_, index) => {
  const finding = { id: `finding-${index}`, source: "correctness", kind: "bug", severity: "medium", file: "test.ts",
    line: index + 1, title: `Issue ${index}`, body: index === 6 ? "🙂".repeat(6000) : "Source details", confidence: 0.9,
    verdict: "n/a", };
  return { task_id: index === 7 ? "" : `review-${index % 2}`, raw_id: finding.id, finding };
});
const usage = (input: number) => ({ input, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 });
const cases = [];
for (const includeCost of [true, false]) {
  const requests = [];
  const batches = [];
  const result = await runDocumentationInventory({ contributors, cwd: process.cwd(), approvedPackages: new Set(), model: "fixture/model",
    onProgress: (event) => { if (event.event === "completed") batches.push(event); },
    runner: { async run(options) {
      const candidates = JSON.parse(options.prompt.split("\n").find((line) => line.startsWith('[{"candidate_id":"documentation-')));
      requests.push({ candidates: candidates.map(({candidate_id}) => candidate_id), finalize: options.finalizeOnLimit });
      const index = requests.length;
      const rows = candidates.map(({candidate_id}, offset) => ({ candidate_id,
        classification: index === 1 && offset === 1 ? "bad" : "repository_only", claims: [] }));
      return { text: JSON.stringify(rows), usage: usage(index * 10), tokens_est: index * 10 + 1,
        endpoint: `actual-${index}`, billing: index === 2 ? "subscription" : "api",
        ...(index === 2 && !includeCost ? {} : {cost_reported: index / 8}) };
    } },
  });
  const qualified = qualifyDocumentation(result);
  cases.push({ includeCost, requests, batches: batches.map(({task_id, failed, result}) => ({task_id, failed,
    cost_reported: result.cost_reported})), usage: result.usage, tokens_est: result.tokens_est, cost_reported: result.cost_reported,
    attempt_costs: result.attempt_costs, task_counts: result.task_counts, complete: result.complete,
    roster: result.candidates.map(({candidate_id, digest, canonical_finding_id, kind, suppression_reason}) =>
      ({candidate_id, digest, canonical_finding_id, kind, suppression_reason})),
    qualified: qualified.findings.map(({id}) => id), sidecars: qualified.sidecars.map(({candidate_id}) => candidate_id) });
}
await Bun.write(output, JSON.stringify({ revision, policy_digest: documentationPolicyDigest(), contributors, cases }, null, 2) + "\n");
