// Deterministic captures from the unchanged TypeScript reference; no providers or network.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import picomatch from "picomatch";
import { buildRecordedRunInput, chunkRerunManifestV3, chunkReviewInput, recordedRunInputDigest, serializeRecordedRunInput } from "../../src/input/chunk.ts";
import { markdownProseLines } from "../../src/input/docs-contract-markdown.ts";
import { parseUnifiedDiff } from "../../src/input/git.ts";
import { ruleId } from "../../src/rules/coderabbit.ts";
import { hasScanIssueIdentity, scanIssueMarker } from "../../src/scan/issues.ts";
import type { ReviewInput } from "../../src/types.ts";

const destination = process.argv[2];
if (!destination) throw new Error("pass the output directory");
async function capture(gate: string, data: unknown) {
  const dir = join(destination, gate);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "vectors.json"), JSON.stringify(data, null, 2) + "\n");
}

const diff = [
  "diff --git a/src/b.ts b/src/b.ts", "--- a/src/b.ts", "+++ b/src/b.ts", "@@ -1 +1 @@", "-old", "+new",
  "diff --git a/src/a.ts b/src/a.ts", "new file mode 100644", "--- /dev/null", "+++ b/src/a.ts", "@@ -0,0 +1,2 @@", "+export const greeting = '🐈';", "+export const n = 2;",
  "diff --git a/deleted.ts b/deleted.ts", "deleted file mode 100644", "--- a/deleted.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-gone",
  "diff --git a/icon.bin b/icon.bin", "Binary files a/icon.bin and b/icon.bin differ", "",
].join("\n");
const hunks = parseUnifiedDiff(diff);
await capture("repo_git", { diff, hunks });

const fingerprints = ["ABCDEF0123".repeat(4), "aB".repeat(32), "g".repeat(40), "a".repeat(39), "a".repeat(40) + "\n"];
const identity = [["Owner/Repo.Name", fingerprints[0]!], ["OWNER_A/Mixed-Case", fingerprints[1]!], ["one/two/three", fingerprints[0]!], ["owner/repo\n", fingerprints[0]!], ...fingerprints.slice(2).map((value) => ["owner/repo", value])].map(([repo, fingerprint]) => {
  try { return { repo, fingerprint, marker: scanIssueMarker(repo!, fingerprint!) }; }
  catch (error) { return { repo, fingerprint, error: (error as Error).message }; }
});
const canonical = scanIssueMarker("Owner/Repo", fingerprints[0]!);
const recognition = [canonical, `prefix ${canonical.toUpperCase()} suffix`, canonical.replace(" -->", "-->"), canonical.replace("revu:scan", "revu:other"), canonical.replace("owner/repo", "owner//repo")].map((body) => ({ body, managed: hasScanIssueIdentity(body) }));
const rule = { source: "yaml" as const, path: "src/**", instructions: "Prefer clear names — use ASCII!\nSecond line" };
const extglobInputs: [string, string[]][] = [
  ["@(a|b)", ["a", "b", "ab", "c", "a/", "@(a|b)"]],
  ["src/+(a|b).ts", ["src/a.ts", "src/abab.ts", "src/.ts", "src/a/b.ts"]],
  ["src/?(a|b).ts", ["src/a.ts", "src/b.ts", "src/.ts", "src/ab.ts"]],
  ["src/*(a|b).ts", ["src/.ts", "src/ba.ts", "src/c.ts", "src/a/b.ts"]],
  ["!(a|b)", ["a", "b", "ab", "c", "a/c", ".env"]],
  ["!!(a|b)", ["a", "b", "ab", "c", "a/c", ""]],
  ["!(a/b)", ["a/b", "a/bb", "a/c", "a", ".env", "a/../b"]],
  ["src/!(a|b).ts", ["src/a.ts", "src/ab.ts", "src/c.ts", "src/.ts"]],
  ["**/!(*.test).@(ts|tsx)", ["a.ts", "a.test.ts", "src/a.test.tsx", "src/.a.tsx", "src/a.test.more.ts", "src/a.js"]],
  ["@(src|test)/**/@(a|b).ts", ["src/a.ts", "src/nested/b.ts", "test/.internal/b.ts", "app/a.ts", "src/../b.ts"]],
  ["@(one|two)/!(*.spec).{ts,tsx}", ["one/a.spec.ts", "two/a.tsx", "two/a.spec.tsx", "one/a.js"]],
  ["@(foo|+(bar|baz)).ts", ["foo.ts", "barbaz.ts", "bazbarbaz.ts", "foobar.ts"]],
  ["@(a/**)", ["a", "a/b", "a/.b", "a/..", "b"]],
  ["@(a/**|b)/c", ["a/c", "a/b/c", "a/b/d/c", "b/c"]],
  ["@(b|a/**)", ["a", "a/b/c", "a/..", "b", "c"]],
  ["@(a|!(b))", ["a", "b", "bar", "c", "x/y"]],
  ["@(!(b)|a)", ["a", "b", "bar", "c", "x/y"]],
  ["src/!(a/**)", ["src/a", "src/a/x", "src/b", "src/b/c", "src/x/../y"]],
  ["@(src|test)/**/**/@(a|b).ts", ["src/a.ts", "src/x/y/b.ts", "test/.x/b.ts", "test/c.ts"]],
  ["@(a|b)/{a..c}", ["a/a", "b/b", "a/c", "a/d", "a/{a..c}"]],
  ["@(src|test)/@([ab]|.env)", ["src/a", "src/c", "src/[ab]", "test/.env", "test/a/"]],
  ["@(foo|bar)?", ["foo", "foox", "bar", "", "bar/"]],
  ["+(a|aa)", ["a", "aa", "+(a|aa)"]],
  ["+(*(a)|*(b))", ["a", "b", "aabbba", "c", "+(*(a)|*(b))"]],
];
const extglobs = extglobInputs.map(([pattern, paths]) => ({
  pattern, paths, matches: paths.map((path) => picomatch(pattern, { dot: true })(path)),
}));
await capture("repo_rules", { identity, recognition, rule: { ...rule, id: ruleId(rule.source, rule.path, rule.instructions) }, extglobs });

const input: ReviewInput = {
  repo: "owner/repo", cwd: "/fixture", mode: "branch", base_sha: "1".repeat(40), head_sha: "2".repeat(40),
  hunks: hunks.slice(0, 2), changed_files: ["src/b.ts", "src/a.ts"],
};
const limits = { maxFiles: 1, maxDiffLines: 500 };
const chunks = chunkReviewInput(input, new Map(), limits);
const recorded = buildRecordedRunInput(chunks);
const first = recorded.chunks[0]!;
const reorderedV1 = {
  chunks: [{
    chunk: { other_files: first.chunk.other_files, files: first.chunk.files, total: first.chunk.total, index: first.chunk.index, id: first.chunk.id },
    source: {
      hunks: first.source.hunks.map(({ added_lines, ...hunk }) => ({ added_lines, ...hunk })),
      changed_files: first.source.changed_files,
      head_sha: first.source.head_sha,
      base_sha: first.source.base_sha,
      mode: first.source.mode,
    },
  }],
  repo: recorded.repo,
  version: 1 as const,
};
const markdown = "---\ntitle: hidden 🐈\n---\n# Intro\n\nUse **bold** and ~~old~~ syntax.\n\n| command | effect |\n| --- | --- |\n| `x` | Changes state |\n\n- [x] Task content\n\n```sh\necho hidden\n```\n\n# Generated\n\nExcluded body.";
const rows = markdown.split("\n").map((text, i) => ({ line: i + 1, text }));
const omissions: [string, number][] = [];
const excluded = "generated";
const prose = [...markdownProseLines(rows, new RegExp(excluded, "i"), (key, count = 1) => omissions.push([key, count]))];
await capture("repo_chunks", {
  input, limits, boundaries: chunks.map(({ chunk }) => ({ id: chunk.id, files: chunk.files })),
  recorded: serializeRecordedRunInput(recorded), digest: recordedRunInputDigest(recorded),
  manifests: chunks.map(({ chunk }) => chunkRerunManifestV3(recorded, chunk.id)),
  reorderedV1: {
    payload: serializeRecordedRunInput(reorderedV1),
    manifest: chunkRerunManifestV3(reorderedV1, first.chunk.id),
  },
  gfm: { markdown, excluded, prose, omissions },
});
