import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [reference, output] = process.argv.slice(2);
const revision = "9edfdfb73dab85e739a73b6014fbc1b9e6d36574";
if (execFileSync("git", ["-C", reference, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() !== revision) {
  throw new Error("wrong reference revision");
}
globalThis.fetch = async () => { throw new Error("network disabled"); };
const load = (path: string) => import(pathToFileURL(join(reference, "src", path)).href);
const { runWalkthrough, parseWalkthrough } = await load("stages/walkthrough.ts");
const { wholeComparisonPack, assembleInputPack } = await load("input/pack.ts");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const base = { repo: "fixture/repo", cwd: "/fixture", mode: "pr", base_sha: "base", head_sha: "head" };
const hunk = (file: string, text: string, line: number) => ({ file, text, new_start: line, new_lines: 1, added_lines: [line] });
const row = (path: string) => ({ path, change: "\x00Summary\t\x7fhere\n", reason: `\uFEFF ${"é".repeat(198)}🙂 tail` });
const changed_files = ["z.ts", "ä.ts", "A.ts", "a.ts", "Ø.ts", "o.ts"];
const reply = "```json\n" + JSON.stringify({ rows: changed_files.map(row) }) + "\n```";
const valid = parseWalkthrough(reply, { ...base, changed_files });
const invalid = ["{}", JSON.stringify({rows: []}), JSON.stringify({rows: [row("a.ts"), row("a.ts")]}),
  JSON.stringify({rows: [row("unchanged.ts")]}), JSON.stringify({rows: Array.from({length: 51}, () => row("a.ts"))})];
const cases = [];
for (const [name, files, hunks, response] of [
  ["scope", changed_files, [hunk("z.ts", "+second", 3), hunk("a.ts", "+alpha", 1), hunk("z.ts", "+first", 1), hunk("foreign.ts", "+excluded", 1)], reply],
  ["boundary", ["z.ts", "a.ts"], [hunk("z.ts", "+" + "🙂".repeat(51_000), 4), hunk("a.ts", "+first", 1)], "{}"],
  ["exact_limit", ["a.ts"], [hunk("a.ts", "+" + "🙂".repeat(49_955) + "x".repeat(6), 1)], "{}"],
  ["header_only", Array.from({length: 25}, (_, i) => `${String(24-i).padStart(2, "0")}-${"x".repeat(9000)}.ts`), [], "{}"],
] as const) {
  const input = { ...base, changed_files: files, hunks };
  const pack = wholeComparisonPack(input);
  const scoped = { ...input, changed_files: [files[0]], hunks: hunks.filter((h) => h.file === files[0]) };
  const context = { chunk: { ...scoped, chunk: { id: "fixture", index: 1, total: 2, files: scoped.changed_files, other_files: [] } } };
  const chunk = await assembleInputPack(scoped, new Map(), context);
  let actual = "";
  const result = await runWalkthrough(input, {
    async run(options) {
      actual = options.prompt;
      return {text: response, usage: {input: 7, cache_read: 1, cache_write: 0, output: 3, reasoning: 0, turns: 1}, tokens_est: 11, cost_reported: 0.25};
    },
  }, "fixture/model", pack.text, {timeoutMs: 1000});
  if (chunk !== await assembleInputPack(scoped, new Map(), context)) throw Error("chunk pack changed");
  cases.push({ name, files: pack.files, omitted_files: pack.omitted_files, truncated: pack.truncated, pack_sha256: digest(pack.text),
    pack_bytes: Buffer.byteLength(pack.text), prompt_sha256: digest(actual), chunk_sha256: digest(chunk), result });
}
await Bun.write(output, JSON.stringify({ revision, changed_files, reply, valid, invalid, cases }, null, 2) + "\n");
