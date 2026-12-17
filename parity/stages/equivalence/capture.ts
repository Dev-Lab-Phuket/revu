import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [reference, output] = process.argv.slice(2);
const revision = "9edfdfb73dab85e739a73b6014fbc1b9e6d36574";
if (execFileSync("git", ["-C", reference, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== revision) throw new Error("wrong reference revision");
globalThis.fetch = async () => { throw new Error("network disabled"); };
const load = (path: string) => import(pathToFileURL(join(reference, "src", path)).href);
const { canonicalFindingKey, prepareEquivalencePairs, groupEquivalentFindings } = await load("stages/finding-equivalence.ts");
const { equivalencePolicyDigest, renderEquivalencePrompt, runEquivalenceStage } = await load("stages/equivalence.ts");
const source = "header\r\nfirst statement\r\nsecond statement\nthird statement\nfooter\n";
const cwd = await mkdtemp(join(tmpdir(), "revu-equivalence-"));
try {
  await writeFile(join(cwd, "source.ts"), source);
  const findings = [4, 2, 3].map((line) => ({ id: `finding-${line}`, fingerprint: `fingerprint-${line}`, line,
    source: "correctness", kind: "bug", severity: line === 2 ? "high" : "medium", file: "source.ts",
    title: `Statement ${line}`, body: "Scoped evidence", confidence: 0.9, verdict: "real", verifier_reason: "Verified",
    custom_agent_name: "Review agent", seen_in: { count: 1, total: 2 } }));
  const eligibility = new Map(findings.map((f) => [canonicalFindingKey(f), {
    source: "runner", verdict: "real", successful: true, kind: "real", contributorsComplete: true,
    contributors: [{identity: "same-sample", customAgentName: "Review agent"}],
  }]));
  const prepared = await prepareEquivalencePairs({ cwd, findings, eligibility });
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const result = await runEquivalenceStage({ cwd, model: "fixture/model", pairs: prepared.pairs,
    runner: { async run(options) {
      if (options.maxTurns !== 1 || options.toolBudget !== 0 || options.finalizeOnLimit || options.transportRetries) throw Error("unexpected request budget");
      const response = prepared.pairs.map((p) => ({pair_id: p.id, reason: "bounded comparison",
        verdict: p.left.line === 2 && p.right.line === 4 ? "unsure" : "same"}));
      return {text: JSON.stringify(response), steps: 1, usage: {input: 10, cache_read: 2, cache_write: 0, output: 3, reasoning: 1, turns: 1},
        tokens_est: 16, billing: "api", endpoint: "actual-api", cost_reported: 0.125};
    } },
  });
  const groups = groupEquivalentFindings(findings, prepared, result.judgments, () => true).map((group) => ({
    id: group.finding.id, seen_in: group.finding.seen_in, custom_agent_name: group.finding.custom_agent_name,
    fingerprints: [...group.fingerprints], contributors_complete: group.contributorsComplete,
  }));
  await Bun.write(output, JSON.stringify({ revision, source, findings, policy_digest: equivalencePolicyDigest(),
    pairs: prepared.pairs.map(({id, payload}) => ({id, payload})), prompt_digest: digest(renderEquivalencePrompt(prepared.pairs)),
    judgments: [...result.judgments], usage: result.usage, cost_reported: result.cost_reported, groups }, null, 2) + "\n");
} finally {
  await rm(cwd, { recursive: true, force: true });
}
